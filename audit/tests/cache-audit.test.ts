import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  POLICIES, LOGGED_POLICY, fitModel, replay, emptyModel, buildReport, calibrate, costliestMisses, groupThreads, ingestLine, loadRequests, pricesFor, simulate,
  bootstrapMargin, billingClass, formatReport, pingVerdict, runAudit, shareLine,
  type LoggedRequest,
} from '../../packages/cli/src/audit'

const T0 = Date.parse('2026-11-01T10:00:00Z')
const OPUS = 'claude-opus-5-5'

/** One Claude Code assistant log line. Minutes are offsets from T0. */
function line(o: { id: string; min: number; ctxRead?: number; w5?: number; w1?: number; input?: number; out?: number; stop?: string | null; session?: string; agent?: string; model?: string }) {
  return JSON.stringify({
    type: 'assistant', timestamp: new Date(T0 + o.min * 60_000).toISOString(), sessionId: o.session ?? 's1',
    isSidechain: !!o.agent, agentId: o.agent,
    message: {
      id: o.id, model: o.model ?? OPUS, stop_reason: o.stop === undefined ? 'end_turn' : o.stop,
      usage: {
        input_tokens: o.input ?? 0, cache_read_input_tokens: o.ctxRead ?? 0, output_tokens: o.out ?? 0,
        cache_creation_input_tokens: (o.w5 ?? 0) + (o.w1 ?? 0),
        cache_creation: { ephemeral_5m_input_tokens: o.w5 ?? 0, ephemeral_1h_input_tokens: o.w1 ?? 0 },
      },
    },
  })
}

function threadsOf(lines: string[]) {
  const reqs = new Map<string, LoggedRequest>()
  for (const l of lines) ingestLine(l, reqs)
  return { reqs, threads: groupThreads(reqs.values()) }
}

describe('log parsing', () => {
  it('dedupes repeated lines of one message, keeps the earliest time and the final stop reason', () => {
    const { reqs } = threadsOf([
      line({ id: 'm1', min: 1, w1: 1000, stop: null }),
      line({ id: 'm1', min: 0, w1: 1000, stop: 'tool_use' }),
      'not json {"usage"',
      JSON.stringify({ type: 'user', message: { usage: {} } }),
    ])
    expect(reqs.size).toBe(1)
    const r = reqs.get('m1')!
    expect(r.t).toBe(T0 / 60_000)
    expect(r.stop).toBe('tool_use')
    expect(r.ctx).toBe(1000)
  })

  it('splits subagents into their own threads and marks them as not main', () => {
    const { threads } = threadsOf([
      line({ id: 'a', min: 0, w1: 100 }),
      line({ id: 'b', min: 1, w5: 100, agent: 'x' }),
    ])
    expect([...threads.keys()].sort()).toEqual(['s1:main', 's1:x'])
    expect(threads.get('s1:x')![0].main).toBe(false)
  })

  it('reads old logs without the 5m/1h split as 5-minute writes', () => {
    const reqs = new Map<string, LoggedRequest>()
    ingestLine(JSON.stringify({ type: 'assistant', timestamp: new Date(T0).toISOString(), sessionId: 's',
      message: { id: 'z', model: OPUS, usage: { input_tokens: 5, cache_creation_input_tokens: 70, cache_read_input_tokens: 25, output_tokens: 1 } } }), reqs)
    expect(reqs.get('z')!.obs).toEqual({ read: 25, w5: 70, w1: 0, input: 5 })
    expect(reqs.get('z')!.ctx).toBe(100)
  })

  it('walks nested folders for .jsonl files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'er-audit-'))
    mkdirSync(join(dir, 'proj', 'sub'), { recursive: true })
    writeFileSync(join(dir, 'proj', 'a.jsonl'), line({ id: 'a', min: 0, w1: 10 }) + '\n')
    writeFileSync(join(dir, 'proj', 'sub', 'b.jsonl'), line({ id: 'b', min: 1, w1: 10, session: 's2' }) + '\n')
    writeFileSync(join(dir, 'proj', 'ignore.txt'), line({ id: 'c', min: 2, w1: 10 }))
    const { reqs, files } = await loadRequests([dir])
    expect(files).toBe(2)
    expect([...reqs.keys()].sort()).toEqual(['a', 'b'])
  })
})

describe('policy pricing, hand-computed at Opus 5.5 rates ($4 in, $20 out, $0.20 read, $5 5m write, $8 1h write)', () => {
  // Two requests 10 minutes apart: 100k context, then 110k.
  const twoTurns = [line({ id: '1', min: 0, w1: 100_000 }), line({ id: '2', min: 10, ctxRead: 100_000, w1: 10_000 })]

  it('5-minute default: the 10-minute pause expires the cache and the whole context is rewritten', () => {
    const c = simulate(threadsOf(twoTurns).threads, POLICIES.A)
    expect(c.w5).toBeCloseTo(0.5 + 0.55, 10)
    expect(c.read).toBe(0)
    expect(c.total).toBeCloseTo(1.05, 10)
  })

  it('1-hour setting: second request reads 100k and writes only the new 10k', () => {
    const c = simulate(threadsOf(twoTurns).threads, POLICIES.B)
    expect(c.w1).toBeCloseTo(0.8 + 0.08, 10)
    expect(c.read).toBeCloseTo(0.02, 10)
    expect(c.total).toBeCloseTo(0.9, 10)
  })

  it('idle ping at 55 minutes keeps a 1-hour entry alive across a 100-minute pause', () => {
    // request 2 ends in tool_use so D sends no pings after it
    const lines = [line({ id: '1', min: 0, w1: 100_000 }), line({ id: '2', min: 100, ctxRead: 100_000, w1: 10_000, stop: 'tool_use' })]
    const { threads } = threadsOf(lines)
    const withPing = simulate(threads, POLICIES.D)
    const without = simulate(threads, POLICIES.B)
    expect(withPing.pings).toBe(1)
    // ping: 100k read + 1 output token; second request: 100k read + 10k 1h write
    expect(withPing.total).toBeCloseTo(0.8 + (0.02 + 20 / 1e6) + 0.02 + 0.08, 10)
    // without the ping the entry expired at 60 min and the full 110k is rewritten
    expect(without.total).toBeCloseTo(0.8 + 0.88, 10)
  })

  it('a 5-minute entry read with a 1-hour request is not upgraded', () => {
    // C writes 5m first (not paused), then after a 3-minute gap still 5m; after a 30-minute pause it asks for 1h
    const lines = [
      line({ id: '1', min: 0, w5: 100_000 }),
      line({ id: '2', min: 3, ctxRead: 100_000, w5: 1_000 }),
      line({ id: '3', min: 33, ctxRead: 0, w1: 102_000 }),
    ]
    const pauseThen1h = { name: '1h after a pause', ttl: (s: { paused: boolean }) => (s.paused ? '1h' : '5m') as '1h' | '5m', ping: () => null }
    const c = simulate(threadsOf(lines).threads, pauseThen1h)
    expect(c.read).toBeCloseTo(100_000 * 0.2 / 1e6, 10) // only request 2 reads
    expect(c.w1).toBeCloseTo(102_000 * 8 / 1e6, 10)
  })

  it('assumption: a 1-hour request does not reuse a live 5-minute entry (billing probe check b settles this)', () => {
    const lines = [line({ id: '1', min: 0, w5: 100_000 }), line({ id: '2', min: 3, ctxRead: 100_000, w1: 1_000 })]
    const mixed = { name: 'mixed', ttl: (_s: unknown, r: LoggedRequest) => (r.id === '2' ? '1h' : '5m') as '1h' | '5m', ping: () => null }
    const c = simulate(threadsOf(lines).threads, mixed)
    expect(c.read).toBe(0)
    expect(c.w1).toBeCloseTo(101_000 * 8 / 1e6, 10)
  })

  it('an abandoned session still pays for every ping up to the cap', () => {
    const c = simulate(threadsOf([line({ id: '1', min: 0, w1: 100_000 })]).threads, POLICIES.D)
    expect(c.pings).toBe(4)
  })

  it('a model switch starts a new chain in every policy', () => {
    const lines = [line({ id: '1', min: 0, w1: 100_000 }), line({ id: '2', min: 1, w1: 101_000, model: 'claude-fable-5-2' })]
    const c = simulate(threadsOf(lines).threads, POLICIES.B, { priceAs: OPUS })
    expect(c.read).toBe(0)
  })

})

describe('calibration and misses', () => {
  it('reproduces logs that follow the billing rules exactly', () => {
    const { threads } = threadsOf([
      line({ id: '1', min: 0, w1: 100_000 }),
      line({ id: '2', min: 30, ctxRead: 100_000, w1: 5_000 }),
      line({ id: '3', min: 200, w1: 106_000 }), // expired after 60 minutes
    ])
    const c = calibrate(threads)
    expect(c.readRatio).toBe(1)
    expect(c.writeRatio).toBe(1)
  })

  it('detects a replay that does not match the logs', () => {
    // The log claims a cache read after a 3-hour gap, which the rules say cannot happen.
    const { threads } = threadsOf([line({ id: '1', min: 0, w1: 100_000 }), line({ id: '2', min: 180, ctxRead: 100_000, w1: 1_000 })])
    expect(calibrate(threads).readRatio).toBe(0)
  })

  it('names the cause of each miss', () => {
    const { threads } = threadsOf([
      line({ id: '1', min: 0, w1: 100_000 }),
      line({ id: '2', min: 90, w1: 101_000 }), // idle over 1 h
      line({ id: '3', min: 91, w1: 102_000 }), // prefix changed inside the TTL
      line({ id: '4', min: 92, w1: 103_000, model: 'claude-sonnet-5-5' }), // model switch
    ])
    const { top } = costliestMisses(threads)
    expect(top.map((m) => m.cause).sort()).toEqual(['idle over 1 h', 'model switch', 'prefix changed'])
  })
})

describe('chains, shared prefix and real breaks', () => {
  it('a request to another model in the same thread does not evict the first model\'s cache', () => {
    const { threads } = threadsOf([
      line({ id: '1', min: 0, w1: 100_000 }),
      line({ id: '2', min: 1, w1: 5_000, model: 'claude-haiku-5-5' }),
      line({ id: '3', min: 2, ctxRead: 100_000, w1: 2_000 }),
    ])
    const { written } = replay(threads, POLICIES.B, {}, emptyModel())
    expect(written.get('3')).toBe(2_000)
  })

  it('after repeated compactions, continues the live chain, not a dead one from an earlier cycle', () => {
    // cycle 1 grows to 900k, compacts to 100k, cycle 2 grows past 890k; the old 900k chain is dead.
    const { threads } = threadsOf([
      line({ id: 'a1', min: 0, w1: 890_000 }),
      line({ id: 'a2', min: 1, ctxRead: 890_000, w1: 10_000 }),
      line({ id: 'b1', min: 200, w1: 100_000 }),
      line({ id: 'b2', min: 201, ctxRead: 100_000, w1: 795_000 }),
      line({ id: 'b3', min: 202, ctxRead: 895_000, w1: 4_000 }),
    ])
    const { written } = replay(threads, POLICIES.B, {}, emptyModel())
    expect(written.get('b2')).toBe(795_000)
    expect(written.get('b3')).toBe(4_000)
  })

  it('a new session reads the shared prefix another live session keeps warm', () => {
    const lines = [line({ id: 'x0', min: -1, w1: 30_000, session: 'warm' })]
    for (let i = 0; i < 5; i++) lines.push(line({ id: `c${i}`, min: i * 120, ctxRead: 30_000, w1: 70_000, session: `s${i}` }))
    const { threads } = threadsOf(lines)
    const model = fitModel(threads)
    expect(model.shared.get('main|claude-opus-5-5')).toBe(30_000)
    // keep one session warm across the others' start times
    const warm = threadsOf([...lines, ...Array.from({ length: 10 }, (_, k) => line({ id: `w${k}`, min: k * 50, ctxRead: 30_000, w1: 1, session: 'warm' }))]).threads
    const { written } = replay(warm, POLICIES.B, {}, model)
    expect(written.get('c2')).toBe(70_000)
  })

  it('a real break inside a warm cache is carried into every policy', () => {
    const { threads } = threadsOf([
      line({ id: '1', min: 0, w1: 100_000 }),
      line({ id: '2', min: 1, ctxRead: 40_000, w1: 61_000 }), // prefix changed at 40k
    ])
    const model = fitModel(threads)
    expect(model.cap.get('2')).toBe(40_000)
    for (const p of [POLICIES.A, POLICIES.B, POLICIES.D]) expect(replay(threads, p, {}, model).written.get('2')).toBe(61_000)
    expect(calibrate(threads, -Infinity, model).writeRatio).toBe(1)
  })
})

describe('report', () => {
  it('--since-days keeps the cache warm across the cutoff and counts only requests after it', () => {
    // 1h thread: request at 0 min warms the cache, request at 30 min reads it. Cut at 20 min.
    const { reqs } = threadsOf([line({ id: '1', min: 0, w1: 100_000 }), line({ id: '2', min: 30, ctxRead: 100_000, w1: 5_000 })])
    const now = T0 / 60_000 + 40
    const r = buildReport(reqs, 1, { sinceDays: 20 / 1440, now })
    expect(r.requests).toBe(1)
    expect(r.calibration.readRatio).toBe(1)
    expect(r.calibration.writeRatio).toBe(1)
    const B = r.policies.find((p) => p.key === 'B')!
    expect(B.all.total).toBeCloseTo(100_000 * 0.2 / 1e6 + 5_000 * 8 / 1e6, 10)
  })

  it('prices unknown models as Opus 5.5 and lists them', () => {
    expect(pricesFor('claude-unknown-9').known).toBe(false)
    const { reqs } = threadsOf([line({ id: '1', min: 0, w1: 1000, model: 'claude-unknown-9' })])
    expect(buildReport(reqs, 1).unpricedModels).toEqual(['claude-unknown-9'])
  })

  it('drops synthetic placeholder messages', () => {
    const { reqs } = threadsOf([line({ id: '1', min: 0, w1: 1000, model: '<synthetic>' })])
    expect(buildReport(reqs, 1).requests).toBe(0)
  })
})

describe('phase 2 corrections', () => {
  it('native setting: main conversation 1 hour, subagents keep 5 minutes', () => {
    const { threads } = threadsOf([
      line({ id: 'm', min: 0, w1: 10_000 }),
      line({ id: 's', min: 1, w5: 20_000, agent: 'x' }),
    ])
    const c = simulate(threads, POLICIES.B)
    expect(c.w1).toBeCloseTo(10_000 * 8 / 1e6, 12)
    expect(c.w5).toBeCloseTo(20_000 * 5 / 1e6, 12)
  })

  it('idle pings go to the main thread only, never to a finished subagent', () => {
    // Give the subagent a 1-hour cache so a ping could land; the rule alone must stop it.
    const threads = threadsOf([line({ id: 's', min: 0, w1: 100_000, agent: 'x' })]).threads
    expect(simulate(threads, { ...POLICIES.D, ttl: () => '1h' }).pings).toBe(0)
    const mainThread = threadsOf([line({ id: 'm', min: 0, w1: 100_000 })]).threads
    expect(simulate(mainThread, { ...POLICIES.D, ttl: () => '1h' }).pings).toBe(4)
  })

  it('$2/day budget reserves a full cold write before each ping: 240k context gets 2 pings, not 4', () => {
    // reserve = 240k x $8/M + $20/M = $1.92002; each sent ping costs 240k x $0.20/M + $20/M = $0.04802
    // ping 1: 0 + 1.92002 <= 2; ping 2: 0.04802 + 1.92002 <= 2; ping 3: 0.09604 + 1.92002 > 2
    const threads = threadsOf([line({ id: '1', min: 0, w1: 240_000 })]).threads
    expect(simulate(threads, POLICIES.D).pings).toBe(2)
    expect(simulate(threads, { ...POLICIES.D, dailyBudget: undefined }).pings).toBe(4)
  })

  it('a context whose cold write alone exceeds the budget is never pinged', () => {
    // 300k x $8/M = $2.40 > $2
    expect(simulate(threadsOf([line({ id: '1', min: 0, w1: 300_000 })]).threads, POLICIES.D).pings).toBe(0)
  })

  it('the budget is spent in time order across threads, not thread by thread', () => {
    // X (240k): reserve $1.92002, so it may ping only while the day's spend is at most $0.07998.
    // Y (200k, starts at 10 min): reserve $1.60002, sent pings cost $0.04002.
    // Time order: X55 (spend 0) goes, Y65 goes (spend 0.08804), X110 is refused, Y120/175/230 go: 5 pings.
    // Charged thread by thread, X would send X55 and X110 before Y spent anything: 6 pings.
    const { threads } = threadsOf([
      line({ id: 'x', min: 0, w1: 240_000, session: 'X' }),
      line({ id: 'y', min: 10, w1: 200_000, session: 'Y' }),
    ])
    const c = simulate(threads, POLICIES.D)
    expect(c.pings).toBe(5)
    expect(c.ping).toBeCloseTo(1 * (0.048 + 20 / 1e6) + 4 * (0.04 + 20 / 1e6), 10)
  })

  it('the budget resets each UTC day', () => {
    // same 240k thread on two days: 2 pings each day
    const { threads } = threadsOf([
      line({ id: 'd1', min: 0, w1: 240_000, session: 'a' }),
      line({ id: 'd2', min: 1440, w1: 240_000, session: 'b' }),
    ])
    expect(simulate(threads, POLICIES.D).pings).toBe(4)
  })

  it('a logged read the timing cannot explain becomes a floor for policies whose cache lasts as long', () => {
    // 1-hour thread, 5-hour gap, yet the log reads 100k (a resumed session's cache)
    const { threads } = threadsOf([
      line({ id: '1', min: 0, w1: 100_000 }),
      line({ id: '2', min: 300, ctxRead: 100_000, w1: 1_000 }),
    ])
    const model = fitModel(threads)
    expect(model.floor.get('2')).toBe(100_000)
    expect(replay(threads, POLICIES.B, {}, model).written.get('2')).toBe(1_000)
    expect(replay(threads, POLICIES.D, {}, model).written.get('2')).toBe(1_000)
    // a 5-minute cache would not have survived the gap
    expect(replay(threads, POLICIES.A, {}, model).written.get('2')).toBe(101_000)
    // the replay check still reports the error the floor hides
    const cal = calibrate(threads, -Infinity, model)
    expect(cal.floored).toBe(1)
    expect(cal.overWrite).toBeCloseTo(100_000 / 101_000, 10) // logged writes: 100k + 1k
  })

  it('the later half counts requests by time and keeps the cache warm across the midpoint', () => {
    // One thread from 0 to 100 min; midpoint 50, so the later half holds only request 3. Request 2 at
    // 40 min keeps the entry warm, so request 3 reads 11k. A split by thread start would drop it.
    const { reqs } = threadsOf([
      line({ id: '1', min: 0, w1: 10_000 }),
      line({ id: '2', min: 40, ctxRead: 10_000, w1: 1_000 }),
      line({ id: '3', min: 100, ctxRead: 11_000, w1: 1_000, stop: 'tool_use' }),
    ])
    const r = buildReport(reqs, 1)
    const B = r.policies.find((p) => p.key === 'B')!
    expect(B.later.total).toBeCloseTo(11_000 * 0.2 / 1e6 + 1_000 * 8 / 1e6, 12)
    expect(r.window.laterFrom).toBe('2026-11-01')
  })

  it('--until drops later requests', () => {
    const { reqs } = threadsOf([line({ id: '1', min: 0, w1: 1000 }), line({ id: '2', min: 3 * 1440, w1: 1000, session: 's2' })])
    expect(buildReport(reqs, 1, { until: T0 / 60_000 + 1440 }).requests).toBe(1)
    expect(buildReport(reqs, 1).requests).toBe(2)
  })

  it('bootstrap interval: fixed seed, equal days give a zero-width interval, mixed days a wide one', () => {
    const same = Array.from({ length: 10 }, () => ({ a: 100, b: 80, d: 78 }))
    expect(bootstrapMargin(same)).toEqual({ point: 0.02, lo: 0.02, hi: 0.02 })
    const mixed = Array.from({ length: 20 }, (_, i) => ({ a: 100, b: 80, d: i % 2 ? 70 : 82 }))
    const m = bootstrapMargin(mixed)
    expect(m.point).toBeCloseTo(0.04, 12)
    expect(m.lo).toBeLessThan(0.04)
    expect(m.hi).toBeGreaterThan(0.04)
    // 20 distinct days: a different seed must give a different interval, the same seed the same one
    const varied = Array.from({ length: 20 }, (_, i) => ({ a: 100 + i, b: 80, d: 60 + 3.7 * i }))
    const v1 = bootstrapMargin(varied)
    expect(bootstrapMargin(varied)).toEqual(v1)
    expect(bootstrapMargin(varied, 2000, 2)).not.toEqual(v1)
    expect(v1.lo).toBeLessThan(v1.point)
    expect(v1.hi).toBeGreaterThan(v1.point)
    expect(pingVerdict({ lo: 0.005 })).toMatch(/not distinguishable/)
    expect(pingVerdict({ lo: 0.015 })).toMatch(/small/)
    expect(pingVerdict({ lo: 0.025 })).toMatch(/live test/)
  })

  it('misses are priced at --price-as rates', () => {
    const { threads } = threadsOf([
      line({ id: '1', min: 0, w1: 100_000, model: 'claude-sonnet-5-5' }),
      line({ id: '2', min: 90, w1: 100_000, model: 'claude-sonnet-5-5' }),
    ])
    // 100k lost at Opus 5.5: (8 - 0.2) per MTok
    expect(costliestMisses(threads, 10, -Infinity, OPUS).byCause['idle over 1 h']).toBeCloseTo(0.78, 10)
    expect(costliestMisses(threads).byCause['idle over 1 h']).toBeCloseTo(100_000 * (4 - 0.1) / 1e6, 10)
  })

  it('billing class: 1-hour main writes read as a subscription and get no env-var advice', () => {
    const sub = threadsOf([line({ id: '1', min: 0, w1: 100_000 }), line({ id: '2', min: 10, ctxRead: 100_000, w1: 1000 })])
    const api = threadsOf([line({ id: '1', min: 0, w5: 100_000 }), line({ id: '2', min: 10, w5: 101_000 })])
    expect(billingClass(sub.threads)).toBe('main-1h')
    expect(billingClass(api.threads)).toBe('api-5m')
    expect(formatReport(buildReport(sub.reqs, 1))).toMatch(/already has the 1-hour cache/)
    const apiText = formatReport(buildReport(api.reqs, 1))
    expect(apiText).toMatch(/set CLAUDE_CODE_PROMPT_CACHE_TTL=1h/)
    expect(apiText).not.toMatch(/already has the 1-hour cache/)
  })
})

describe('sharing is safe', () => {
  // Planted strings that must never leave the machine.
  const SECRETS = ['secret-session-7f3a', 'agent-hush-42', 'acme-internal-repo', '/Users/alice', 'claude-codename-zeta', 'msg_PRIVATE', 'feature/leak-branch']
  function plantedDir() {
    const dir = mkdtempSync(join(tmpdir(), 'er-share-'))
    mkdirSync(join(dir, '-Users-alice-acme-internal-repo'), { recursive: true })
    const rows: string[] = []
    for (let k = 0; k < 6; k++) {
      for (const [i, min] of [0, 30, 200].entries()) {
        const o = JSON.parse(line({ id: `msg_PRIVATE_${k}_${i}`, min: k * 1440 + min, w1: 50_000 + i, session: `secret-session-7f3a-${k}`, ctxRead: i ? 50_000 : 0 }))
        o.cwd = '/Users/alice/acme-internal-repo'
        o.gitBranch = 'feature/leak-branch'
        rows.push(JSON.stringify(o))
      }
      rows.push(line({ id: `msg_PRIVATE_side_${k}`, min: k * 1440 + 5, w5: 9000, session: `secret-session-7f3a-${k}`, agent: 'agent-hush-42' }))
      rows.push(line({ id: `msg_PRIVATE_code_${k}`, min: k * 1440 + 6, w5: 9000, session: `secret-session-7f3a-${k}`, model: 'claude-codename-zeta' }))
    }
    writeFileSync(join(dir, '-Users-alice-acme-internal-repo', 'secret-session-7f3a.jsonl'), rows.join('\n') + '\n')
    return dir
  }

  it('--share prints one line of numbers and fixed words, with no planted string', async () => {
    const out = await runAudit({ dirs: [plantedDir()], share: true })
    for (const sec of SECRETS) expect(out).not.toContain(sec)
    expect(out.split('\n')).toHaveLength(1)
    expect(out).toMatch(/^echoregent-audit replay-\d+ \| billing=(api-5m|main-1h|mixed) \| days=\d+ \| requests~\d+k \| models=([a-z0-9-]+:\d+%,?){1,3} \| native-saving=-?[\d.]+% later \| pings=\+-?[\d.]+pt \[-?[\d.]+,-?[\d.]+\] later \| replay-error=[\d.]+% \| main-pauses 5-60m:\d+ 60-280m:\d+ >280m:\d+$/)
    expect(out).toContain('other:')
  })

  it('--json carries no session id, agent id or message id', async () => {
    const out = await runAudit({ dirs: [plantedDir()], json: true })
    for (const sec of ['secret-session-7f3a', 'agent-hush-42', 'msg_PRIVATE', '/Users/alice']) expect(out).not.toContain(sec)
    expect(JSON.parse(out).misses.top.every((m: { thread: string }) => /^thread-\d+$/.test(m.thread))).toBe(true)
  })

  it('shareLine on an empty report says so', () => {
    expect(shareLine(buildReport(new Map(), 0))).toBe('echoregent-audit replay-3 | no requests')
  })
})
