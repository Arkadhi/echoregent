# EchoRegent cache autopilot: product requirements

EchoRegent will first ship as a cache-lifetime controller for Claude Code API-key users, launched through a read-only audit of their own logs. The controller changes no byte the model reads, so it cannot lose a task. On the owner's 44 days of real Claude Code traffic, priced at API-key rates, it cuts the bill by 29.9% against Claude Code's default, and by 24.5% on the second half of the window.

Most of that saving comes from a setting Anthropic already ships. `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` alone gives 26.0% (21.2% on the second half). The controller's own share is the gap above that setting: 3.3 points on the second half, just above the 3-point bar the live test sets for shipping it. That gap is the product's whole case, and it rests on one user's pause pattern until outside users run the audit.

Status: owner decision of 2026-12-03 ("Audit + controller"). Source analysis: council round 1 solver report, `echoregent-research/reports/council-r1/r1-opus-solver.md`.

## The problem

Prompt caching makes a long coding session cheap only while the cache stays alive. Claude Code on an API key writes the main conversation with a 5-minute lifetime (TTL). Every time the user reads output, thinks or takes a call for more than 5 minutes, the next request rewrites the whole context at 1.25x the input price. The owner's median context is about 250k tokens, so one expiry on Opus 5.5 costs about $1.25.

On the owner's main threads, 35.3% of the gaps after a finished turn (`stop_reason: end_turn`) exceed 5 minutes. After a tool call (`tool_use`) only 1.4% do. So the waste sits in human pauses, which a coding benchmark with no pauses never shows.

## Who it is for

1. **Claude Code users who pay by API key**, first. They get the 5-minute default and pay for every expiry.
2. **Subscription users** get the audit and the meter only. Claude Code already gives them a 1-hour cache, and the terms for automated keep-warm requests on a subscription are unclear.
3. **Codex users**, later (weeks 5-6). OpenAI's cache tiers differ (30 minutes at 1.25x, 12 hours at 2.5x) and need their own billing probe.

## What ships

### 1. `echoregent audit` (built, on branch `feat/cache-audit`)

It reads Claude Code's local logs (`~/.claude/projects`, or `--dir`) and never contacts a provider. It prints:

- what the same requests cost under each cache policy, over the whole window and the second half;
- a replay check: simulated cache reads and writes against what the logs report, which must agree within 1%;
- the costliest cache misses, grouped by cause: idle over 1 hour, idle over 5 minutes, model switch, or a changed prefix;
- one recommendation line, such as "set `CLAUDE_CODE_PROMPT_CACHE_TTL=1h`".

`--json` gives the raw report so anyone can recompute it. `--price-as MODEL` prices every request at one model's rates, which makes policies compare on identical traffic.

### 2. Cache-lifetime controller in the proxy (not built)

`echoregent wrap claude` starts the local proxy and points that one Claude Code process at it. On each request the proxy:

1. hashes the model-visible content with the `cache_control` fields removed;
2. rewrites only the `ttl` values, longer TTLs first, as the API requires;
3. hashes again, and forwards the original body unchanged if the two hashes differ;
4. forwards every header unchanged;
5. meters reads, 5-minute writes, 1-hour writes, output and pings, with the stock-default cost beside each.

After each response it schedules keep-warm requests (pings). A ping replays the last request with `max_tokens: 0`, which Anthropic documents as cache pre-warming, and `max_tokens: 1` where 0 is rejected.

| Thread | TTL | Pings |
|---|---|---|
| Main conversation | 1 hour | After `end_turn`, one every 55 minutes, at most 4 by default (later fitted to the user's own return times) |
| Subagents | 5 minutes | After `tool_use`, one every 270 seconds while the tool runs, at most 11 |

A new real request cancels pending pings. Subagents stay on 5 minutes because they run unattended, and on unattended threads the 1-hour cache costs 6.1% more than the default.

### What it never does

- Change any text, tool, model, effort or thinking setting.
- Ping on subscription (OAuth) traffic by default.
- Spend more than a daily ping budget, $2 by default.
- Ping a context below the provider's minimum cacheable length.
- Send anything when a request fails the hash check: it forwards the original body and logs the mismatch.

## Measured on the owner's logs

Run on 2026-12-06 with `echoregent audit --dir ~/.claude-shared-history/projects --price-as claude-opus-5-5`: 33,295 requests, 392 threads, 44.2 days.

| Policy | All days | Saving | Second half |
|---|---:|---:|---:|
| A. API-key default, every write 5 minutes | $6,214.54 | baseline | baseline |
| B. `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` | $4,599.04 | 26.0% | 21.2% |
| C. Kompressor-style: 1 hour after a pause, tool-wait pings | $4,674.54 | 24.8% | 19.8% |
| D. 1 hour plus idle pings every 55 minutes, at most 4 | $4,390.89 | 29.3% | 23.7% |
| F. EchoRegent controller | $4,354.16 | 29.9% | 24.5% |

These numbers replace the council report's (B 28.3%, F 33.0%, 29.2% on the held-out half). The council replay matched logged cache writes to within 0.1%, but that agreement was two errors of about 10% each cancelling out:

- **It ignored the shared prefix.** A new session, or one after compaction, still reads the system prompt and tools from cache, because other sessions keep that prefix warm. The fitted size is 27,691 tokens on Opus 5.5 main threads and 9,198 on Sonnet 5.5. Without it, every cold start was priced as a full rewrite. Cold starts are most common under the 5-minute default, so this overstated policy A and every saving measured against it.
- **It missed real cache breaks inside a warm cache.** 12.7% of logged writes (371 requests) come from a changed prompt prefix that timing cannot explain. The audit now carries each break into every policy: no policy may reuse past the point where the real prefix broke.

The audit also replays one cache chain per model in each thread, because each model has its own cache and Claude Code interleaves requests to a second model.

How the replay was checked:

- **Replay check.** Replaying each thread's logged TTL reproduces 104.8% of logged cache writes. The leftover 4.9% are writes the replay adds that the logs do not have, mostly full-context reads after gaps of many hours. Those happen when a session is resumed or forked from another log file, which timestamps cannot reveal. Priced as 1-hour writes, the leftover is worth at most $90.13, 1.5% of policy A, so a policy difference above 1.5 points is real.
- **Unit tests.** 22 hand-computed cases in `audit/tests/cache-audit.test.ts`. Each rule has a test that fails when the rule is broken: the ping refresh, the 1-hour-only reuse, one chain per model, choosing the chain with the longest live prefix after a compaction, the shared prefix, and the break caps.
- **One assumption the billing probe settles.** The audit assumes a 1-hour request cannot reuse a live 5-minute entry. No shipped policy reaches that case, because a pause long enough to switch TTL has already expired the 5-minute entry.

The audit found two other costs the controller cannot fix. Idle gaps over an hour cost $583.66 in rewrites over the window. Switching models mid-session cost $215.35, since the new model starts with a cold cache.

## How we decide: the $300 eval

The kill rule for this product follows the owner's decision of 2026-12-03. A change that sends byte-identical model input is judged by mechanical proof of identity on every request, not by a task trial. Content changes keep the strict rule: any failure on a task the baseline solves 3 out of 3 times kills the change.

| Stage | Cost | What runs | Decision rule, fixed before the test |
|---|---:|---|---|
| 0. Offline replay | $0 | The owner's logs (done), then 5-10 outside API-key users run the audit and share only the summary line. | If the median outside user's gain of F over B is under 1 point, ship the audit and the setting advice only. |
| 1. Billing probe | about $10 | Sonnet 5.5, 20k-token prefix, 8 checks: a proxy-set 1-hour write is billed as 1-hour; a 5-minute entry read with a 1-hour request is not upgraded; pings at 4.5 and 55 minutes turn later writes into reads; `max_tokens: 0` works with Claude Code's thinking settings; mixed-TTL ordering errors are caught; Claude Code's 1-hour header survives the proxy; separate workspaces do not share cache. | Any check that disagrees with the docs: drop or fix that mechanism before stage 2. |
| 2. Live trace replay | about $60 | 3 days of the owner's real request timing, about 2,000 requests, with contexts scaled to a tenth and 1-token output. Arms A, B and F, each in its own workspace. | Ship F on by default only if its invoice is at least 3 points below B and at least 15 below A, with every arm's prediction within 2 points of its invoice. Kill F if it is within 1 point of B. |
| 3. Live Claude Code tasks | about $150 | Sonnet 5.5, 12 tasks with 3 repeats, arms A and F, with scripted pauses drawn from the owner's gap distribution, plus 4 tasks run A against A to measure noise. | The hash log must show identical bytes on every request. Cost passes if F's median per-task invoice is below A's. |
| 4. Codex probe | about $30 | 30-minute against 12-hour tiers, and a 29-minute ping. | Add Codex only if pings refresh as documented. |
| Reserve | about $50 | Reruns. | Hard stop at $310. |

## Build plan

| Week | Work | Done when |
|---|---|---|
| 1 | `echoregent audit` with the replay check | Done 2026-12-06, with a corrected replay (see above) |
| 2 | TTL rewrite, hash gate and header pass-through in the proxy; billing-probe script | Stage 1 passes all 8 checks |
| 3 | Ping scheduler, cap fitting, ping budget, cancel on new request | A 24-hour soak with zero hash mismatches |
| 4 | Stage 2; publish the audit with its result as the headline | The stage 2 rule is applied as written |
| 5-6 | Codex Responses support, stage 3 | Stage 3 report published with every row |
| 7+ | Backup: deterministic folding of build and test output | Its own offline gate: under 5% of weighted spend means stop |

## What would make this wrong

- **Most of the saving is a native setting.** 26.0 of the 29.9 points come from one env var. If stage 2 shows F within 1 point of B, the controller adds nothing a user cannot get alone.
- **One user's timing.** Capping every context at 150k tokens keeps the ranking (B 20.0%, F 25.0% in the solver's run), but nobody else's pause pattern has been measured.
- **Anthropic can change the default.** It already gives subscriptions the 1-hour cache.
- **Pings spend money while the user is away.** Kompressor chose not to send them for that reason. The budget cap and the meter must make this visible.
- **The replay models conversations as append-only.** It assumes Claude Code's breakpoint sits on the last block. The replay check supports this for the policy the logs used, and no log shows a 5-minute main thread directly.

## Not in scope

Content compression, memory, the reader adapter, effort or model changes. Each changes what the model reads or how it reasons, so each needs the task-level rule and its own decision.
