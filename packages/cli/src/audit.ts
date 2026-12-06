// `echoregent audit`: read-only replay of local Claude Code logs, priced under each cache policy.
// It never contacts a provider. Billing rules follow Anthropic's prompt-caching docs:
// - an entry lives from the start of the request that writes or reads it (5 min or 1 h);
// - a read restarts the entry's own lifetime, so a 5-minute entry stays 5-minute;
// - a 1-hour write can only reuse a live 1-hour entry (a later 1h breakpoint that misses wins).
// Model of a conversation: append-only. A model change or a context drop of more than half starts a
// new chain, which costs the same in every policy.
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline'

export type Ttl = '5m' | '1h'

export interface LoggedRequest {
  id: string
  t: number // minutes since epoch, earliest log line for this message
  model: string
  ctx: number // input + cache read + cache write tokens
  out: number
  thread: string // sessionId + agent id for subagents, or ':main'
  main: boolean
  stop: string | null
  obs: { read: number; w5: number; w1: number; input: number }
}

export interface Prices { input: number; output: number; w5: number; w1: number; read: number } // $ per token

const M = 1e6
const price = (input: number, output: number, read: number): Prices =>
  ({ input: input / M, output: output / M, w5: (input * 1.25) / M, w1: (input * 2) / M, read: read / M })

// $/MTok from Anthropic's model pages (checked 2026-12-06). Writes are 1.25x (5 min) and 2x (1 h) of input.
// Order matters: the first prefix that matches wins.
export const PRICE_TABLE: Array<[string, Prices]> = [
  ['claude-opus-5-5', price(4, 20, 0.2)],
  ['claude-opus-5', price(5, 25, 0.5)],
  ['claude-opus-4', price(5, 25, 0.5)],
  ['claude-sonnet-5-5', price(2, 10, 0.1)],
  ['claude-sonnet-5', price(2, 10, 0.2)],
  ['claude-sonnet-4', price(3, 15, 0.3)],
  ['claude-fable-5-2', price(8, 40, 0.2)],
  ['claude-mythos-5-2', price(8, 40, 0.2)],
  ['claude-fable-5-1', price(10, 50, 0.25)],
  ['claude-mythos-5-1', price(10, 50, 0.25)],
  ['claude-fable-5', price(10, 50, 1)],
  ['claude-haiku-5-5', price(0.1, 0.5, 0.01)], // cache read assumed 0.1x; not on the model page
  ['claude-haiku-4', price(1, 5, 0.1)],
]
export const FALLBACK_MODEL = 'claude-opus-5-5'

export function pricesFor(model: string): { prices: Prices; known: boolean } {
  for (const [prefix, p] of PRICE_TABLE) if (model.startsWith(prefix)) return { prices: p, known: true }
  return { prices: PRICE_TABLE[0][1], known: false }
}

/** Claude Code log folders that exist on this machine. */
export function defaultLogDirs(): string[] {
  const dirs = [join(homedir(), '.claude', 'projects')]
  if (process.env.CLAUDE_CONFIG_DIR) dirs.unshift(join(process.env.CLAUDE_CONFIG_DIR, 'projects'))
  return dirs.filter((d) => existsSync(d))
}

function* jsonlFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const s = statSync(p, { throwIfNoEntry: false })
    if (!s) continue
    if (s.isDirectory()) yield* jsonlFiles(p)
    else if (name.endsWith('.jsonl')) yield p
  }
}

type Json = Record<string, any>

/** Add one log line to the request map. Exported for tests. */
export function ingestLine(line: string, reqs: Map<string, LoggedRequest>): void {
  if (!line.includes('"usage"')) return
  let d: Json
  try { d = JSON.parse(line) } catch { return }
  const m: Json = d?.message ?? {}
  const u: Json | undefined = m.usage
  const id: string | undefined = m.id
  if (!u || !id || d.type !== 'assistant' || typeof d.timestamp !== 'string') return
  const t = Date.parse(d.timestamp) / 60_000
  if (!Number.isFinite(t)) return
  const prev = reqs.get(id)
  if (prev) {
    // Claude Code logs one line per content block; usage repeats. Keep the earliest time, last stop reason.
    prev.t = Math.min(prev.t, t)
    if (m.stop_reason) prev.stop = m.stop_reason
    return
  }
  const cc: Json = u.cache_creation ?? {}
  const hasSplit = u.cache_creation != null
  const w5 = hasSplit ? Number(cc.ephemeral_5m_input_tokens ?? 0) : Number(u.cache_creation_input_tokens ?? 0)
  const w1 = hasSplit ? Number(cc.ephemeral_1h_input_tokens ?? 0) : 0
  const read = Number(u.cache_read_input_tokens ?? 0)
  const input = Number(u.input_tokens ?? 0)
  const main = !d.isSidechain
  reqs.set(id, {
    id, t, model: String(m.model ?? ''), ctx: input + read + w5 + w1, out: Number(u.output_tokens ?? 0),
    thread: `${d.sessionId ?? '?'}:${main ? 'main' : (d.agentId ?? 'side')}`, main,
    stop: m.stop_reason ?? null, obs: { read, w5, w1, input },
  })
}

export async function loadRequests(dirs: string[]): Promise<{ reqs: Map<string, LoggedRequest>; files: number }> {
  const reqs = new Map<string, LoggedRequest>()
  let files = 0
  for (const dir of dirs) {
    for (const file of jsonlFiles(dir)) {
      files++
      const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
      for await (const line of rl) ingestLine(line, reqs)
    }
  }
  return { reqs, files }
}

export function groupThreads(reqs: Iterable<LoggedRequest>): Map<string, LoggedRequest[]> {
  const threads = new Map<string, LoggedRequest[]>()
  for (const r of reqs) {
    if (r.ctx <= 0 || r.model === '<synthetic>') continue
    const list = threads.get(r.thread) ?? []
    list.push(r)
    threads.set(r.thread, list)
  }
  for (const list of threads.values()) list.sort((a, b) => a.t - b.t)
  return threads
}

export interface PolicyState { main: boolean; paused: boolean; logged: Ttl }
export interface Policy {
  name: string
  ttl: (s: PolicyState, r: LoggedRequest) => Ttl
  /** Keep-warm pings after this response: [interval minutes, max pings], or null. */
  ping: (s: PolicyState, r: LoggedRequest, ttl: Ttl) => [number, number] | null
}

const never = () => null
export const POLICIES: Record<string, Policy> = {
  A: { name: 'API-key default (every write 5 min)', ttl: () => '5m', ping: never },
  B: { name: 'Native setting: CLAUDE_CODE_PROMPT_CACHE_TTL=1h', ttl: () => '1h', ping: never },
  C: {
    name: 'Kompressor-style: 1h after a pause, tool-wait pings',
    ttl: (s) => (s.paused ? '1h' : '5m'),
    ping: (_s, r) => (r.stop === 'tool_use' ? [4.5, 11] : null),
  },
  D: { name: '1h + idle pings every 55 min (max 4)', ttl: () => '1h', ping: (_s, r) => (r.stop === 'end_turn' ? [55, 4] : null) },
  F: {
    name: 'EchoRegent controller: main 1h + idle pings, subagents 5m + tool-wait pings',
    ttl: (s) => (s.main ? '1h' : '5m'),
    ping: (s, r) => (s.main && r.stop === 'end_turn' ? [55, 4] : !s.main && r.stop === 'tool_use' ? [4.5, 11] : null),
  },
}

export interface Cost { read: number; w5: number; w1: number; out: number; ping: number; pings: number; total: number }
const zero = (): Cost => ({ read: 0, w5: 0, w1: 0, out: 0, ping: 0, pings: 0, total: 0 })

export interface SimOptions {
  /** Price every request at this model's rates, so policies compare on identical traffic. */
  priceAs?: string
  /** Only threads whose first request is before ('first') or at/after ('second') the window midpoint. */
  half?: 'first' | 'second'
  /**
   * Count only requests at or after this time (minutes since epoch). Earlier requests are still
   * replayed so the cache is warm at the cutoff, as it was in reality.
   */
  countFrom?: number
}

const life = (ttl: Ttl) => (ttl === '5m' ? 5 : 60)
type Entry = { pos: number; ttl: Ttl; exp: number }
export function windowOf(threads: Map<string, LoggedRequest[]>, countFrom = -Infinity): { start: number; end: number } {
  let start = Infinity, end = -Infinity
  for (const rs of threads.values()) for (const r of rs) {
    if (r.t < countFrom) continue
    start = Math.min(start, r.t); end = Math.max(end, r.t)
  }
  return { start, end }
}

function inHalf(rs: LoggedRequest[], half: SimOptions['half'], mid: number, countFrom: number) {
  const first = rs.find((r) => r.t >= countFrom)
  if (!first) return false
  if (!half) return true
  return half === 'first' ? first.t < mid : first.t >= mid
}

/** What the replay learns from the logs before it prices any policy. */
export interface ReplayModel {
  /**
   * Shared prefix (system prompt and tools) in tokens, per `main|model` key: the median cache read on
   * requests that were cold in reality. Any session with that key keeps it warm for the others.
   */
  shared: Map<string, number>
  /**
   * Per request id: the logged cache read when the real cache broke inside a warm chain (a changed
   * prefix the timing cannot explain). No policy may reuse past that point.
   */
  cap: Map<string, number>
}
export const emptyModel = (): ReplayModel => ({ shared: new Map(), cap: new Map() })

const sharedKey = (r: LoggedRequest) => `${r.main ? 'main' : 'side'}|${r.model}`
const loggedTtl = (rs: LoggedRequest[]): Ttl => {
  let w1 = 0, w5 = 0
  for (const r of rs) { w1 += r.obs.w1; w5 += r.obs.w5 }
  return w1 >= w5 ? '1h' : '5m'
}
const loggedWrite = (r: LoggedRequest) => r.obs.w5 + r.obs.w1 + r.obs.input

/** The policy the logs actually ran: each thread's own logged TTL, no pings. */
export const LOGGED_POLICY: Policy = { name: 'as logged', ttl: (s) => s.logged, ping: () => null }

interface ReplayResult { cost: Cost; written: Map<string, number>; reusedTokens: number; cold: Set<string> }
type Lane = { model: string; last: number; used: number; entries: Entry[] }

export function replay(threads: Map<string, LoggedRequest[]>, policy: Policy, opts: SimOptions, model: ReplayModel): ReplayResult {
  const cost = zero()
  const written = new Map<string, number>()
  const cold = new Set<string>()
  let reusedTokens = 0
  const from = opts.countFrom ?? -Infinity
  const { start, end } = windowOf(threads, from)
  const mid = (start + end) / 2
  const list = [...threads.values()]
  const inScope = list.map((rs) => inHalf(rs, opts.half, mid, from))
  const states: PolicyState[] = list.map((rs) => ({ main: rs[0].main, paused: false, logged: loggedTtl(rs) }))
  // One thread can hold several cache chains: one per model (each model has its own cache), and a new
  // one when the context shrinks by more than half (compaction, or a small side request).
  const lanes: Lane[][] = list.map(() => [])
  const sharedLive = new Map<string, { exp: number; ttl: Ttl }>()
  const refreshShared = (key: string, t: number, ttl: Ttl) => {
    const cur = sharedLive.get(key)
    const keep = cur && cur.exp >= t && cur.ttl === '1h' ? '1h' : ttl // a read restarts the entry's own TTL
    sharedLive.set(key, { exp: Math.max(cur?.exp ?? -Infinity, t + life(keep)), ttl: keep })
  }
  // Replay all threads in time order, because the shared prefix links them.
  const order: Array<[number, number]> = []
  list.forEach((rs, ti) => rs.forEach((_r, i) => order.push([ti, i])))
  order.sort((a, b) => list[a[0]][a[1]].t - list[b[0]][b[1]].t)
  for (const [ti, i] of order) {
    const rs = list[ti], r = rs[i], state = states[ti]
    const prev = i ? rs[i - 1] : undefined
    const p = pricesFor(opts.priceAs ?? r.model).prices
    if (prev && r.t - prev.t > 5) state.paused = true
    const ttl = policy.ttl(state, r)
    // The cache serves the longest live prefix. Among this model's chains that the request could
    // continue (its context is at least half the chain's last), take the one with the longest live
    // entry; with none live, extend the chain used most recently.
    const liveHit = (l: Lane) => l.entries
      .filter((e) => e.exp >= r.t && (ttl === '5m' || e.ttl === '1h'))
      .reduce<Entry | undefined>((b, e) => (!b || e.pos > b.pos ? e : b), undefined)
    let lane: Lane | undefined
    let hit: Entry | undefined
    for (const l of lanes[ti]) {
      if (l.model !== r.model || r.ctx < 0.5 * l.last) continue
      const h = liveHit(l)
      const better = h && (!hit || Math.min(h.pos, r.ctx) > Math.min(hit.pos, r.ctx))
      if (better || (!hit && !h && (!lane || l.used > lane.used))) { lane = l; hit = h }
    }
    if (!lane) {
      lane = { model: r.model, last: r.ctx, used: r.t, entries: [] }
      lanes[ti].push(lane)
      if (lanes[ti].length > 8) { // evict the least recently used chain, never the one in use
        const lru = lanes[ti].reduce((b, l) => (l.used < b.used ? l : b))
        lanes[ti].splice(lanes[ti].indexOf(lru), 1)
      }
    }
    let reused = hit ? Math.min(hit.pos, r.ctx) : 0
    if (!hit) cold.add(r.id)
    const key = sharedKey(r)
    const prefix = model.shared.get(key) ?? 0
    const sh = sharedLive.get(key)
    if (prefix > 0 && sh && sh.exp >= r.t && (ttl === '5m' || sh.ttl === '1h')) reused = Math.max(reused, Math.min(prefix, r.ctx))
    const cap = model.cap.get(r.id)
    if (cap !== undefined) reused = Math.min(reused, cap)
    const counted = inScope[ti] && r.t >= from
    if (counted) {
      cost.read += reused * p.read
      if (ttl === '1h') cost.w1 += (r.ctx - reused) * p.w1
      else cost.w5 += (r.ctx - reused) * p.w5
      cost.out += r.out * p.output
      written.set(r.id, r.ctx - reused)
      reusedTokens += reused
    }
    if (hit) hit.exp = r.t + life(hit.ttl)
    lane.entries.push({ pos: r.ctx, ttl, exp: r.t + life(ttl) })
    lane.entries = lane.entries.slice(-4)
    lane.last = r.ctx
    lane.used = r.t
    refreshShared(key, r.t, ttl)
    const pg = policy.ping(state, r, ttl)
    if (pg) {
      const [interval, max] = pg
      const next = rs[i + 1]
      const horizon = next ? next.t - r.t : Infinity // abandoned sessions still pay their pings
      const latest = lane.entries[lane.entries.length - 1]
      for (let n = 1; n <= max && n * interval < horizon && latest.exp >= r.t + n * interval; n++) {
        if (counted) {
          cost.ping += latest.pos * p.read + p.output // replay with max_tokens 1 (0 where accepted)
          cost.pings++
        }
        latest.exp = r.t + n * interval + life(latest.ttl)
        refreshShared(key, r.t + n * interval, latest.ttl)
      }
    }
  }
  cost.total = cost.read + cost.w5 + cost.w1 + cost.out + cost.ping
  return { cost, written, reusedTokens, cold }
}

/** Price one policy on the logged request timing. */
export function simulate(threads: Map<string, LoggedRequest[]>, policy: Policy, opts: SimOptions = {}, model: ReplayModel = emptyModel()): Cost {
  return replay(threads, policy, opts, model).cost
}

/** Learn the shared prefix sizes and the real mid-cache breaks from the logs. */
export function fitModel(threads: Map<string, LoggedRequest[]>): ReplayModel {
  // Requests with no live entry in their own chain under the logged settings: what they still read
  // from cache is the shared prefix.
  const { cold } = replay(threads, LOGGED_POLICY, {}, emptyModel())
  const samples = new Map<string, number[]>()
  for (const rs of threads.values()) for (const r of rs) {
    if (!cold.has(r.id)) continue
    const key = sharedKey(r)
    if (!samples.has(key)) samples.set(key, [])
    samples.get(key)!.push(r.obs.read)
  }
  const model = emptyModel()
  for (const [key, v] of samples) {
    if (v.length < 5) continue // too few cold starts to trust a median
    v.sort((a, b) => a - b)
    const median = v[Math.floor((v.length - 1) / 2)]
    if (median > 0) model.shared.set(key, median)
  }
  const { written } = replay(threads, LOGGED_POLICY, {}, model)
  for (const rs of threads.values()) for (const r of rs) {
    if (loggedWrite(r) - (written.get(r.id) ?? 0) > 1024) model.cap.set(r.id, r.obs.read)
  }
  return model
}

/**
 * Calibration: replay the policy the logs actually ran and compare with the tokens the logs report.
 * A replay that cannot reproduce the past cannot price a counterfactual.
 * - `unexplained`: share of logged writes the timing cannot explain (real prefix breaks). These become
 *   caps, carried into every policy.
 * - `overWrite`: share of writes the replay makes that the logs did not: the model's remaining error.
 */
export function calibrate(threads: Map<string, LoggedRequest[]>, countFrom = -Infinity, model: ReplayModel = emptyModel(), priceAs?: string) {
  const { written, reusedTokens } = replay(threads, LOGGED_POLICY, { countFrom }, model)
  const raw = replay(threads, LOGGED_POLICY, { countFrom }, { shared: model.shared, cap: new Map() }).written
  const sim = { read: reusedTokens, write: 0 }
  const obs = { read: 0, write: 0, input: 0 }
  let over = 0, overDollars = 0, unexplained = 0, capped = 0
  for (const rs of threads.values()) for (const r of rs) {
    if (r.t < countFrom) continue
    const w = written.get(r.id) ?? 0
    sim.write += w
    obs.read += r.obs.read; obs.write += r.obs.w5 + r.obs.w1; obs.input += r.obs.input
    over += Math.max(0, w - loggedWrite(r))
    overDollars += Math.max(0, w - loggedWrite(r)) * pricesFor(priceAs ?? r.model).prices.w1 // upper bound: priced as 1-hour writes
    unexplained += Math.max(0, loggedWrite(r) - (raw.get(r.id) ?? 0))
    if (model.cap.has(r.id)) capped++
  }
  const logged = obs.write + obs.input
  return {
    sim, obs, readRatio: sim.read / obs.read, writeRatio: sim.write / logged,
    overWrite: over / logged, overDollars, unexplained: unexplained / logged, capped,
  }
}

export type MissCause = 'idle over 1 h' | 'idle over 5 min' | 'model switch' | 'prefix changed'
export interface Miss { thread: string; t: number; lostTokens: number; dollars: number; gapMinutes: number; cause: MissCause }

/** Cache misses as logged: requests that reread less than half of the previous context. */
export function costliestMisses(threads: Map<string, LoggedRequest[]>, limit = 10, countFrom = -Infinity): { top: Miss[]; byCause: Record<MissCause, number> } {
  const misses: Miss[] = []
  const byCause: Record<MissCause, number> = { 'idle over 1 h': 0, 'idle over 5 min': 0, 'model switch': 0, 'prefix changed': 0 }
  for (const rs of threads.values()) {
    for (let i = 1; i < rs.length; i++) {
      const prev = rs[i - 1], r = rs[i]
      if (r.t < countFrom) continue
      if (r.obs.read >= 0.5 * prev.ctx) continue
      if (r.ctx < 0.5 * prev.ctx) continue // compaction or a new chain, not a miss
      const lost = Math.min(prev.ctx, r.ctx) - r.obs.read
      if (lost <= 0) continue
      const p = pricesFor(r.model).prices
      const gap = r.t - prev.t
      const wroteOneHour = r.obs.w1 >= r.obs.w5
      const cause: MissCause = r.model !== prev.model ? 'model switch'
        : gap > 60 ? 'idle over 1 h'
        : gap > 5 && !wroteOneHour ? 'idle over 5 min'
        : 'prefix changed'
      const dollars = lost * ((wroteOneHour ? p.w1 : p.w5) - p.read)
      byCause[cause] += dollars
      misses.push({ thread: r.thread, t: r.t, lostTokens: lost, dollars, gapMinutes: gap, cause })
    }
  }
  misses.sort((a, b) => b.dollars - a.dollars)
  return { top: misses.slice(0, limit), byCause }
}

export interface AuditReport {
  files: number
  requests: number
  threads: number
  days: number
  unpricedModels: string[]
  calibration: ReturnType<typeof calibrate>
  sharedPrefix: Record<string, number>
  policies: Array<{ key: string; name: string; all: Cost; secondHalf: Cost }>
  misses: ReturnType<typeof costliestMisses>
  observedTokens: { read: number; w5: number; w1: number; input: number; out: number }
}

export function buildReport(reqs: Map<string, LoggedRequest>, files: number, opts: { priceAs?: string; sinceDays?: number; now?: number } = {}): AuditReport {
  const now = opts.now ?? Date.now() / 60_000
  const countFrom = opts.sinceDays ? now - opts.sinceDays * 1440 : -Infinity
  const threads = groupThreads(reqs.values())
  const model = fitModel(threads)
  const { start, end } = windowOf(threads, countFrom)
  const unpriced = new Set<string>()
  const observed = { read: 0, w5: 0, w1: 0, input: 0, out: 0 }
  let requests = 0
  let threadCount = 0
  for (const rs of threads.values()) {
    if (rs.some((r) => r.t >= countFrom)) threadCount++
    for (const r of rs) {
    if (r.t < countFrom) continue
    requests++
    if (!pricesFor(r.model).known) unpriced.add(r.model)
    observed.read += r.obs.read; observed.w5 += r.obs.w5; observed.w1 += r.obs.w1
    observed.input += r.obs.input; observed.out += r.out
    }
  }
  const policies = Object.entries(POLICIES).map(([key, p]) => ({
    key, name: p.name,
    all: simulate(threads, p, { priceAs: opts.priceAs, countFrom }, model),
    secondHalf: simulate(threads, p, { priceAs: opts.priceAs, half: 'second', countFrom }, model),
  }))
  return {
    files, requests, threads: threadCount, days: requests ? (end - start) / 1440 : 0,
    unpricedModels: [...unpriced], calibration: calibrate(threads, countFrom, model, opts.priceAs), sharedPrefix: Object.fromEntries(model.shared), policies,
    misses: costliestMisses(threads, 10, countFrom), observedTokens: observed,
  }
}

const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const pct = (part: number, base: number) => (base > 0 ? `${(((base - part) / base) * 100).toFixed(1)}%` : 'n/a')

export function formatReport(r: AuditReport): string {
  if (!r.requests) return 'No Claude Code requests with usage found. Pass --dir with your Claude Code projects folder.'
  const A = r.policies.find((p) => p.key === 'A')!
  const B = r.policies.find((p) => p.key === 'B')!
  const F = r.policies.find((p) => p.key === 'F')!
  const cal = r.calibration
  const errShare = cal.overDollars / A.all.total
  const calOk = errShare <= 0.02
  const lines = [
    `EchoRegent cache audit (read-only; nothing was sent anywhere)`,
    `${r.requests.toLocaleString()} requests, ${r.threads} threads, ${r.days.toFixed(1)} days, ${r.files} log files.`,
    `Priced at API-key list prices. A subscription bill is different; this shows what the same work costs on an API key.`,
    '',
    `Replay check: replaying your logged cache settings gives ${(cal.writeRatio * 100).toFixed(1)}% of your logged cache writes. The replay adds ${(cal.overWrite * 100).toFixed(1)}% writes your logs do not have (usually a session resumed or forked from another log file), worth at most ${usd(cal.overDollars)}, ${(errShare * 100).toFixed(1)}% of policy A. ${calOk ? 'Policy differences larger than that are real.' : 'That is over 2%: treat the differences below as rough.'}`,
    `${(cal.unexplained * 100).toFixed(1)}% of your logged writes came from cache breaks that timing does not explain (${cal.capped} requests, usually a changed prompt prefix). Every policy pays for them.`,
    '',
    'What the same requests cost under each cache policy:',
    `  ${'policy'.padEnd(78)} ${'all days'.padStart(12)} ${'saving'.padStart(7)} ${'2nd half'.padStart(7)}`,
  ]
  for (const p of r.policies) {
    lines.push(`  ${`${p.key}. ${p.name}`.padEnd(78)} ${usd(p.all.total).padStart(12)} ${pct(p.all.total, A.all.total).padStart(7)} ${pct(p.secondHalf.total, A.secondHalf.total).padStart(7)}`)
  }
  lines.push('  Savings are against A. Pings are included in every total, including pings to sessions you never resumed.')
  lines.push('', 'Costliest cache misses in your logs (dollars above what a cache hit would have cost):')
  for (const [cause, dollars] of Object.entries(r.misses.byCause)) lines.push(`  ${cause.padEnd(18)} ${usd(dollars)}`)
  for (const m of r.misses.top) {
    lines.push(`  ${new Date(m.t * 60_000).toISOString().slice(0, 16)}  ${usd(m.dollars).padStart(8)}  ${Math.round(m.lostTokens / 1000)}k tokens  gap ${m.gapMinutes.toFixed(0)} min  ${m.cause}`)
  }
  const nativeGain = (A.all.total - B.all.total) / A.all.total
  const nativeGainHeld = (A.secondHalf.total - B.secondHalf.total) / A.secondHalf.total
  const ctrlOverNative = (B.secondHalf.total - F.secondHalf.total) / A.secondHalf.total
  lines.push('')
  if (nativeGain > 0.02) {
    lines.push(`Recommendation: on an API key, set CLAUDE_CODE_PROMPT_CACHE_TTL=1h (Claude Code v2.1.242+). It would have cut this bill by ${(nativeGain * 100).toFixed(1)}% (${(nativeGainHeld * 100).toFixed(1)}% on the second half).`)
  } else {
    lines.push(`Recommendation: keep the 5-minute default. The 1-hour cache saves ${(nativeGain * 100).toFixed(1)}% on your timing, too little to matter.`)
  }
  lines.push(`The EchoRegent controller (F) adds ${(ctrlOverNative * 100).toFixed(1)} points over that setting on the second half. It is not shipped yet.`)
  if (r.unpricedModels.length) lines.push(`Unknown models priced as ${FALLBACK_MODEL}: ${r.unpricedModels.join(', ')}`)
  return lines.join('\n')
}

export async function runAudit(opts: { dirs?: string[]; json?: boolean; priceAs?: string; sinceDays?: number }): Promise<string> {
  const dirs = opts.dirs?.length ? opts.dirs : defaultLogDirs()
  if (!dirs.length) throw new Error('No Claude Code log folder found. Pass --dir PATH (usually ~/.claude/projects).')
  for (const d of dirs) if (!existsSync(d)) throw new Error(`Log folder not found: ${d}`)
  const { reqs, files } = await loadRequests(dirs)
  const report = buildReport(reqs, files, { priceAs: opts.priceAs, sinceDays: opts.sinceDays })
  return opts.json ? JSON.stringify(report, null, 2) : formatReport(report)
}
