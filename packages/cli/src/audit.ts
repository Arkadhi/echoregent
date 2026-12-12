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
  /**
   * Daily ping budget in dollars (UTC days, all threads together). A ping goes out only if the day's
   * ping spend plus the cost of a full cold write of its context stays within the budget, because a
   * ping that misses the cache rewrites everything. A ping that goes out is charged what it costs.
   */
  dailyBudget?: number
}

const never = () => null
// Claude Code's own setting covers only the main conversation; subagents keep 5 minutes unless
// CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL is also set (code.claude.com/docs/en/prompt-caching, 2026-12-09).
const nativeTtl = (s: PolicyState): Ttl => (s.main ? '1h' : '5m')
export const PING_BUDGET = 2
export const POLICIES: Record<string, Policy> = {
  A: { name: 'API-key default (every write 5 min)', ttl: () => '5m', ping: never },
  B: { name: 'Native setting: CLAUDE_CODE_PROMPT_CACHE_TTL=1h (main 1h, subagents 5m)', ttl: nativeTtl, ping: never },
  D: {
    name: `Native setting + EchoRegent idle pings on the main thread (55 min, max 4, $${PING_BUDGET}/day)`,
    ttl: nativeTtl,
    ping: (s, r) => (s.main && r.stop === 'end_turn' ? [55, 4] : null),
    dailyBudget: PING_BUDGET,
  },
}

export interface Cost { read: number; w5: number; w1: number; out: number; ping: number; pings: number; total: number }
const zero = (): Cost => ({ read: 0, w5: 0, w1: 0, out: 0, ping: 0, pings: 0, total: 0 })

export interface SimOptions {
  /** Price every request at this model's rates, so policies compare on identical traffic. */
  priceAs?: string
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
  /**
   * Per request id: the logged cache read when the logs read more than the timing allows (usually a
   * session resumed or forked from another log file, whose cache the replay cannot see). A policy whose
   * cache lasts at least as long as the logged one reads at least that much.
   */
  floor: Map<string, number>
}
export const emptyModel = (): ReplayModel => ({ shared: new Map(), cap: new Map(), floor: new Map() })

const sharedKey = (r: LoggedRequest) => `${r.main ? 'main' : 'side'}|${r.model}`
const loggedTtl = (rs: LoggedRequest[]): Ttl => {
  let w1 = 0, w5 = 0
  for (const r of rs) { w1 += r.obs.w1; w5 += r.obs.w5 }
  return w1 >= w5 ? '1h' : '5m'
}
const loggedWrite = (r: LoggedRequest) => r.obs.w5 + r.obs.w1 + r.obs.input

/** The policy the logs actually ran: each thread's own logged TTL, no pings. */
export const LOGGED_POLICY: Policy = { name: 'as logged', ttl: (s) => s.logged, ping: () => null }

export interface ReplayResult {
  cost: Cost
  written: Map<string, number>
  reusedTokens: number
  cold: Set<string>
  /** Counted dollars per UTC day (day = floor(minutes / 1440)), requests and pings together. */
  byDay: Map<number, number>
}
type Lane = { model: string; last: number; used: number; entries: Entry[] }
type PingSeries = { t0: number; n: number; interval: number; max: number; horizon: number; ti: number; entry: Entry; key: string; p: Prices }

export function replay(threads: Map<string, LoggedRequest[]>, policy: Policy, opts: SimOptions, model: ReplayModel): ReplayResult {
  const cost = zero()
  const written = new Map<string, number>()
  const cold = new Set<string>()
  const byDay = new Map<number, number>()
  const addDay = (t: number, dollars: number) => { const d = Math.floor(t / 1440); byDay.set(d, (byDay.get(d) ?? 0) + dollars) }
  let reusedTokens = 0
  const from = opts.countFrom ?? -Infinity
  const list = [...threads.values()]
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
  // Pings are charged in time order across all threads, because the daily budget is shared.
  const pending: PingSeries[] = []
  const spent = new Map<number, number>() // ping dollars per UTC day, counted or not: the budget is real
  const nextPingAt = (s: PingSeries) => s.t0 + s.n * s.interval
  const firePing = (s: PingSeries) => {
    const at = nextPingAt(s)
    if (s.entry.exp < at) return false // the entry expired before the ping: nothing to keep warm
    const actual = s.entry.pos * s.p.read + s.p.output // replay with max_tokens 1 (0 where accepted)
    if (policy.dailyBudget !== undefined) {
      const day = Math.floor(at / 1440)
      const worst = s.entry.pos * s.p.w1 + s.p.output // a ping that misses rewrites the whole context
      if ((spent.get(day) ?? 0) + worst > policy.dailyBudget) return false
      spent.set(day, (spent.get(day) ?? 0) + actual)
    }
    if (at >= from) {
      cost.ping += actual
      cost.pings++
      addDay(at, actual)
    }
    s.entry.exp = at + life(s.entry.ttl)
    refreshShared(s.key, at, s.entry.ttl)
    return true
  }
  const drainPings = (until: number) => {
    for (;;) {
      let k = -1
      for (let j = 0; j < pending.length; j++) if (nextPingAt(pending[j]) <= until && (k < 0 || nextPingAt(pending[j]) < nextPingAt(pending[k]))) k = j
      if (k < 0) return
      const s = pending[k]
      const sent = firePing(s)
      s.n++
      if (!sent || s.n > s.max || s.n * s.interval >= s.horizon) pending.splice(k, 1)
    }
  }
  // Replay all threads in time order, because the shared prefix links them.
  const order: Array<[number, number]> = []
  list.forEach((rs, ti) => rs.forEach((_r, i) => order.push([ti, i])))
  order.sort((a, b) => list[a[0]][a[1]].t - list[b[0]][b[1]].t)
  for (const [ti, i] of order) {
    const rs = list[ti], r = rs[i], state = states[ti]
    drainPings(r.t)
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
    const floor = model.floor.get(r.id)
    if (floor !== undefined && life(ttl) >= life(state.logged)) reused = Math.max(reused, Math.min(floor, r.ctx))
    const cap = model.cap.get(r.id)
    if (cap !== undefined) reused = Math.min(reused, cap)
    if (r.t >= from) {
      const dollars = reused * p.read + (r.ctx - reused) * (ttl === '1h' ? p.w1 : p.w5) + r.out * p.output
      cost.read += reused * p.read
      if (ttl === '1h') cost.w1 += (r.ctx - reused) * p.w1
      else cost.w5 += (r.ctx - reused) * p.w5
      cost.out += r.out * p.output
      addDay(r.t, dollars)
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
      if (interval < horizon) pending.push({ t0: r.t, n: 1, interval, max, horizon, ti, entry: lane.entries[lane.entries.length - 1], key, p })
    }
  }
  drainPings(Infinity)
  cost.total = cost.read + cost.w5 + cost.w1 + cost.out + cost.ping
  return { cost, written, reusedTokens, cold, byDay }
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
    const gap = loggedWrite(r) - (written.get(r.id) ?? 0)
    if (gap > 1024) model.cap.set(r.id, r.obs.read)
    else if (gap < -1024) model.floor.set(r.id, r.obs.read)
  }
  return model
}

/**
 * Calibration: replay the policy the logs actually ran and compare with the tokens the logs report.
 * A replay that cannot reproduce the past cannot price a counterfactual.
 * - `unexplained`: share of logged writes the timing cannot explain (real prefix breaks). These become
 *   caps, carried into every policy.
 * - `overWrite`: share of writes the replay makes that the logs did not, before the floor: the model's
 *   own error. Those requests become floors, so the policies below no longer pay for them.
 */
export function calibrate(threads: Map<string, LoggedRequest[]>, countFrom = -Infinity, model: ReplayModel = emptyModel(), priceAs?: string) {
  const { written, reusedTokens } = replay(threads, LOGGED_POLICY, { countFrom }, model)
  const raw = replay(threads, LOGGED_POLICY, { countFrom }, { shared: model.shared, cap: new Map(), floor: new Map() }).written
  const unfloored = replay(threads, LOGGED_POLICY, { countFrom }, { ...model, floor: new Map() }).written
  const sim = { read: reusedTokens, write: 0 }
  const obs = { read: 0, write: 0, input: 0 }
  let over = 0, overDollars = 0, unexplained = 0, capped = 0, floored = 0
  for (const rs of threads.values()) for (const r of rs) {
    if (r.t < countFrom) continue
    const w = written.get(r.id) ?? 0
    sim.write += w
    obs.read += r.obs.read; obs.write += r.obs.w5 + r.obs.w1; obs.input += r.obs.input
    const u = unfloored.get(r.id) ?? 0
    over += Math.max(0, u - loggedWrite(r))
    overDollars += Math.max(0, u - loggedWrite(r)) * pricesFor(priceAs ?? r.model).prices.w1 // upper bound: priced as 1-hour writes
    unexplained += Math.max(0, loggedWrite(r) - (raw.get(r.id) ?? 0))
    if (model.cap.has(r.id)) capped++
    if (model.floor.has(r.id)) floored++
  }
  const logged = obs.write + obs.input
  return {
    sim, obs, readRatio: sim.read / obs.read, writeRatio: sim.write / logged,
    overWrite: over / logged, overDollars, unexplained: unexplained / logged, capped, floored,
  }
}

export type MissCause = 'idle over 1 h' | 'idle over 5 min' | 'model switch' | 'prefix changed'
export interface Miss { thread: string; t: number; lostTokens: number; dollars: number; gapMinutes: number; cause: MissCause }

/** Cache misses as logged: requests that reread less than half of the previous context. */
export function costliestMisses(threads: Map<string, LoggedRequest[]>, limit = 10, countFrom = -Infinity, priceAs?: string): { top: Miss[]; byCause: Record<MissCause, number> } {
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
      const p = pricesFor(priceAs ?? r.model).prices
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

/** Bump when a change to the replay can move any reported number. */
export const REPLAY_MODEL_VERSION = 3

/** Which TTL the logs show on main-conversation writes. */
export type BillingClass = 'api-5m' | 'main-1h' | 'mixed'
export function billingClass(threads: Map<string, LoggedRequest[]>, countFrom = -Infinity): BillingClass {
  let w1 = 0, w5 = 0
  for (const rs of threads.values()) for (const r of rs) {
    if (!r.main || r.t < countFrom) continue
    w1 += r.obs.w1; w5 += r.obs.w5
  }
  const share = w1 + w5 > 0 ? w1 / (w1 + w5) : 0
  return share >= 0.9 ? 'main-1h' : share <= 0.1 ? 'api-5m' : 'mixed'
}

/** Seeded PRNG so the interval is the same on every run. */
function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Day-block bootstrap of a policy margin: sum(b - d) / sum(a) over resampled days, where a, b, d are
 * one day's dollars under the baseline, the native setting and the candidate. Days are resampled whole
 * because requests within a day share caches.
 */
export function bootstrapMargin(days: Array<{ a: number; b: number; d: number }>, n = 2000, seed = 1): { point: number; lo: number; hi: number } {
  const ratio = (xs: typeof days) => {
    let num = 0, den = 0
    for (const x of xs) { num += x.b - x.d; den += x.a }
    return den > 0 ? num / den : 0
  }
  const point = ratio(days)
  if (days.length < 2) return { point, lo: point, hi: point }
  const rand = mulberry32(seed)
  const stats: number[] = []
  for (let k = 0; k < n; k++) stats.push(ratio(days.map(() => days[Math.floor(rand() * days.length)])))
  stats.sort((x, y) => x - y)
  return { point, lo: stats[Math.floor(0.025 * (n - 1))], hi: stats[Math.ceil(0.975 * (n - 1))] }
}

/** Main-thread pauses after a finished turn, in minutes: the gaps idle pings act on. */
export function pauseBins(threads: Map<string, LoggedRequest[]>, countFrom = -Infinity) {
  const bins = { under5: 0, to60: 0, to280: 0, over280: 0 }
  for (const rs of threads.values()) for (let i = 0; i + 1 < rs.length; i++) {
    const r = rs[i]
    if (!r.main || r.stop !== 'end_turn' || rs[i + 1].t < countFrom) continue
    const g = rs[i + 1].t - r.t
    if (g < 5) bins.under5++; else if (g < 60) bins.to60++; else if (g < 280) bins.to280++; else bins.over280++
  }
  return bins
}

export interface AuditReport {
  replayModel: number
  window: { start: string; end: string; laterFrom: string }
  files: number
  requests: number
  threads: number
  days: number
  billing: BillingClass
  unpricedModels: string[]
  /** Share of requests per model, by price-table name; anything else is 'other'. */
  modelMix: Record<string, number>
  calibration: ReturnType<typeof calibrate>
  sharedPrefix: Record<string, number>
  policies: Array<{ key: string; name: string; all: Cost; later: Cost }>
  /** D over B on the later half, as a share of A's later-half bill, with a 95% day-block bootstrap interval. */
  pingMargin: { point: number; lo: number; hi: number; days: number }
  pauses: ReturnType<typeof pauseBins>
  misses: ReturnType<typeof costliestMisses>
  observedTokens: { read: number; w5: number; w1: number; input: number; out: number }
}

const isoDay = (minutes: number) => new Date(minutes * 60_000).toISOString().slice(0, 10)

export function buildReport(reqs: Map<string, LoggedRequest>, files: number, opts: { priceAs?: string; sinceDays?: number; until?: number; now?: number } = {}): AuditReport {
  const until = opts.until ?? Infinity
  const now = opts.now ?? (Number.isFinite(until) ? until : Date.now() / 60_000)
  const countFrom = opts.sinceDays ? now - opts.sinceDays * 1440 : -Infinity
  const kept = [...reqs.values()].filter((r) => r.t <= until)
  const threads = groupThreads(kept)
  const model = fitModel(threads)
  const { start, end } = windowOf(threads, countFrom)
  // The later half counts requests by time, with the cache replayed warm across the midpoint.
  const laterFrom = Math.max(countFrom, (start + end) / 2)
  const unpriced = new Set<string>()
  const observed = { read: 0, w5: 0, w1: 0, input: 0, out: 0 }
  const mixCount = new Map<string, number>()
  let requests = 0
  let threadCount = 0
  for (const rs of threads.values()) {
    if (rs.some((r) => r.t >= countFrom)) threadCount++
    for (const r of rs) {
      if (r.t < countFrom) continue
      requests++
      const known = PRICE_TABLE.find(([prefix]) => r.model.startsWith(prefix))
      if (!known) unpriced.add(r.model)
      const name = known ? known[0] : 'other'
      mixCount.set(name, (mixCount.get(name) ?? 0) + 1)
      observed.read += r.obs.read; observed.w5 += r.obs.w5; observed.w1 += r.obs.w1
      observed.input += r.obs.input; observed.out += r.out
    }
  }
  const later = new Map<string, ReplayResult>()
  const policies = Object.entries(POLICIES).map(([key, p]) => {
    const l = replay(threads, p, { priceAs: opts.priceAs, countFrom: laterFrom }, model)
    later.set(key, l)
    return { key, name: p.name, all: simulate(threads, p, { priceAs: opts.priceAs, countFrom }, model), later: l.cost }
  })
  const dayKeys = [...later.get('A')!.byDay.keys()].sort((x, y) => x - y)
  const series = dayKeys.map((d) => ({ a: later.get('A')!.byDay.get(d) ?? 0, b: later.get('B')!.byDay.get(d) ?? 0, d: later.get('D')!.byDay.get(d) ?? 0 }))
  // Local thread ids never leave this function: misses carry a neutral label instead.
  const misses = costliestMisses(threads, 10, countFrom, opts.priceAs)
  const label = new Map<string, string>()
  for (const m of misses.top) { if (!label.has(m.thread)) label.set(m.thread, `thread-${label.size + 1}`); m.thread = label.get(m.thread)! }
  return {
    replayModel: REPLAY_MODEL_VERSION,
    window: requests ? { start: isoDay(start), end: isoDay(end), laterFrom: isoDay(laterFrom) } : { start: '', end: '', laterFrom: '' },
    files, requests, threads: threadCount, days: requests ? (end - start) / 1440 : 0,
    billing: billingClass(threads, countFrom),
    unpricedModels: [...unpriced],
    modelMix: Object.fromEntries([...mixCount].map(([k, v]) => [k, v / Math.max(1, requests)])),
    calibration: calibrate(threads, countFrom, model, opts.priceAs), sharedPrefix: Object.fromEntries(model.shared), policies,
    pingMargin: { ...bootstrapMargin(series), days: series.length },
    pauses: pauseBins(threads, countFrom),
    misses, observedTokens: observed,
  }
}

const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const pct = (part: number, base: number) => (base > 0 ? `${(((base - part) / base) * 100).toFixed(1)}%` : 'n/a')
const pts = (x: number) => (x * 100).toFixed(1)

/** Verdict on idle pings from the interval: a lower bound at or under 1 point is noise. */
export function pingVerdict(m: { lo: number }): string {
  if (m.lo <= 0.01) return 'That is not distinguishable from the native setting alone.'
  if (m.lo <= 0.02) return 'That is real but small: too little to justify running a proxy yet.'
  return 'That is large enough to be worth a live test on an API key.'
}

export function formatReport(r: AuditReport): string {
  if (!r.requests) return 'No Claude Code requests with usage found. Pass --dir with your Claude Code projects folder.'
  const A = r.policies.find((p) => p.key === 'A')!
  const B = r.policies.find((p) => p.key === 'B')!
  const cal = r.calibration
  const errShare = cal.overDollars / A.all.total
  const billingLine = r.billing === 'main-1h'
    ? 'Your main conversation already writes 1-hour cache entries (a Claude subscription, or the setting below is already on). On a subscription the dollars below are API list-price equivalents of the plan usage these requests used.'
    : r.billing === 'api-5m'
      ? 'Your main conversation writes 5-minute cache entries, the API-key default. The dollars below are API list prices.'
      : 'Your main conversation mixes 5-minute and 1-hour cache writes. The dollars below are API list prices.'
  const lines = [
    `EchoRegent cache audit, replay model ${r.replayModel} (read-only; nothing was sent anywhere)`,
    `${r.window.start} to ${r.window.end} UTC: ${r.requests.toLocaleString()} requests, ${r.threads} threads, ${r.days.toFixed(1)} days, ${r.files} log files. Later half starts ${r.window.laterFrom}.`,
    billingLine,
    '',
    `Replay check: replaying your logged cache settings at first adds ${(cal.overWrite * 100).toFixed(1)}% cache writes your logs do not have, worth at most ${usd(cal.overDollars)} (${(errShare * 100).toFixed(1)}% of policy A). Most are sessions resumed or forked from another log file. Those ${cal.floored} requests now keep their logged cache read under every policy whose cache lasts at least as long as yours did.`,
    `${(cal.unexplained * 100).toFixed(1)}% of your logged writes came from cache breaks that timing does not explain (${cal.capped} requests, usually a changed prompt prefix). Every policy pays for them.`,
    '',
    'What the same requests cost under each cache policy:',
    `  ${'policy'.padEnd(92)} ${'all days'.padStart(12)} ${'saving'.padStart(7)} ${'later half'.padStart(10)}`,
  ]
  for (const p of r.policies) {
    lines.push(`  ${`${p.key}. ${p.name}`.padEnd(92)} ${usd(p.all.total).padStart(12)} ${pct(p.all.total, A.all.total).padStart(7)} ${pct(p.later.total, A.later.total).padStart(10)}`)
  }
  lines.push('  Savings are against A. D includes every ping, also pings to sessions you never came back to.')
  lines.push('', 'Costliest cache misses in your logs (dollars above what a cache hit would have cost):')
  for (const [cause, dollars] of Object.entries(r.misses.byCause)) lines.push(`  ${cause.padEnd(18)} ${usd(dollars)}`)
  for (const m of r.misses.top) {
    lines.push(`  ${new Date(m.t * 60_000).toISOString().slice(0, 16)}  ${usd(m.dollars).padStart(8)}  ${Math.round(m.lostTokens / 1000)}k tokens  gap ${m.gapMinutes.toFixed(0)} min  ${m.cause}`)
  }
  const nativeGain = (A.all.total - B.all.total) / A.all.total
  const nativeGainLater = (A.later.total - B.later.total) / A.later.total
  lines.push('')
  if (r.billing === 'main-1h') {
    lines.push('Recommendation: your main conversation already has the 1-hour cache, so the setting changes nothing for you.')
    const sw = r.misses.byCause['model switch'], idle = r.misses.byCause['idle over 1 h']
    if (sw >= 1) lines.push(`  Model switches mid-session cost ${usd(sw)}: each switch rereads the whole conversation with no cache. Pick the model when the session starts.`)
    if (idle >= 1) lines.push(`  Pauses over an hour cost ${usd(idle)}: the next turn rewrites the whole context. After a long break, /clear or a new session is cheaper when you do not need the history.`)
  } else if (nativeGain > 0.02) {
    lines.push(`Recommendation: set CLAUDE_CODE_PROMPT_CACHE_TTL=1h (Claude Code v2.1.242+). It would have cut this bill by ${pts(nativeGain)}% (${pts(nativeGainLater)}% on the later half).`)
  } else {
    lines.push(`Recommendation: keep the 5-minute default. The 1-hour cache saves ${pts(nativeGain)}% on your timing, too little to matter.`)
  }
  const m = r.pingMargin
  lines.push(`EchoRegent idle pings (D) would add ${pts(m.point)} points over the native setting on the later half (95% interval ${pts(m.lo)} to ${pts(m.hi)}, ${m.days} days). ${pingVerdict(m)} Pings run only on API keys and are not shipped yet.`)
  if (r.unpricedModels.length) lines.push(`Unknown models priced as ${FALLBACK_MODEL}: ${r.unpricedModels.join(', ')}`)
  return lines.join('\n')
}

/**
 * One line to share. Built only from numbers, fixed words and price-table model names, so it cannot
 * carry a path, project name, session id, timestamp or prompt text.
 */
export function shareLine(r: AuditReport): string {
  if (!r.requests) return `echoregent-audit replay-${r.replayModel} | no requests`
  const A = r.policies.find((p) => p.key === 'A')!
  const B = r.policies.find((p) => p.key === 'B')!
  const mix = Object.entries(r.modelMix).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([k, v]) => `${k}:${Math.round(v * 100)}%`).join(',')
  const roundK = (n: number) => `${Math.max(1, Math.round(n / 1000))}k`
  const m = r.pingMargin
  return [
    `echoregent-audit replay-${r.replayModel}`,
    `billing=${r.billing}`,
    `days=${Math.round(r.days)}`,
    `requests~${roundK(r.requests)}`,
    `models=${mix}`,
    `native-saving=${pct(B.later.total, A.later.total)} later`,
    `pings=+${pts(m.point)}pt [${pts(m.lo)},${pts(m.hi)}] later`,
    `replay-error=${pts(r.calibration.overDollars / A.all.total)}%`,
    `main-pauses 5-60m:${r.pauses.to60} 60-280m:${r.pauses.to280} >280m:${r.pauses.over280}`,
  ].join(' | ')
}

export async function runAudit(opts: { dirs?: string[]; json?: boolean; share?: boolean; priceAs?: string; sinceDays?: number; until?: number }): Promise<string> {
  const dirs = opts.dirs?.length ? opts.dirs : defaultLogDirs()
  if (!dirs.length) throw new Error('No Claude Code log folder found. Pass --dir PATH (usually ~/.claude/projects).')
  for (const d of dirs) if (!existsSync(d)) throw new Error(`Log folder not found: ${d}`)
  const { reqs, files } = await loadRequests(dirs)
  const report = buildReport(reqs, files, { priceAs: opts.priceAs, sinceDays: opts.sinceDays, until: opts.until })
  if (opts.share) return shareLine(report)
  return opts.json ? JSON.stringify(report, null, 2) : formatReport(report)
}
