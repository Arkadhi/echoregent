import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  POLICIES, LOGGED_POLICY, fitModel, replay, emptyModel, buildReport, calibrate, costliestMisses, groupThreads, ingestLine, loadRequests, pricesFor, simulate,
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
    const c = simulate(threadsOf(lines).threads, { ...POLICIES.C, ping: () => null })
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

  it('second-half split keeps only threads that start after the window midpoint', () => {
    const lines = [line({ id: '1', min: 0, w1: 1000 }), line({ id: '2', min: 100, w1: 1000, session: 's2' })]
    const { threads } = threadsOf(lines)
    expect(simulate(threads, POLICIES.B, { half: 'second' }).w1).toBeCloseTo(1000 * 8 / 1e6, 12)
    expect(simulate(threads, POLICIES.B, { half: 'first' }).w1).toBeCloseTo(1000 * 8 / 1e6, 12)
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
    for (const p of [POLICIES.A, POLICIES.B, POLICIES.F]) expect(replay(threads, p, {}, model).written.get('2')).toBe(61_000)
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
