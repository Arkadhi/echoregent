# EchoRegent cache autopilot: product requirements

EchoRegent will first ship as a cache-lifetime controller for Claude Code API-key users, launched through a read-only audit of their own logs. The controller changes no byte the model reads, so it cannot lose a task. On the owner's 44 days of real Claude Code traffic, priced at API-key rates, it cuts the bill by 32.1% against Claude Code's default, and by 26.4% on the second half of the window.

Most of that saving comes from a setting Anthropic already ships. `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` alone gives 27.4% (22.1% on the second half). The controller's own share is the gap above that setting: 4.3 points on the second half. That gap is the product's whole case, and it rests on one user's pause pattern until outside users run the audit.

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

Run on 2026-12-06 with `echoregent audit --dir ~/.claude-shared-history/projects --price-as claude-opus-5-5`: 33,255 requests, 392 threads, 44.2 days.

| Policy | All days | Saving | Second half |
|---|---:|---:|---:|
| A. API-key default, every write 5 minutes | $6,216.96 | baseline | baseline |
| B. `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` | $4,513.37 | 27.4% | 22.1% |
| C. Kompressor-style: 1 hour after a pause, tool-wait pings | $4,589.21 | 26.2% | 20.8% |
| D. 1 hour plus idle pings every 55 minutes, at most 4 | $4,259.57 | 31.5% | 25.6% |
| F. EchoRegent controller | $4,224.01 | 32.1% | 26.4% |

How these were checked:

- **Replay check.** Replaying the TTL each thread actually used reproduces 100.0% of logged cache reads and 100.3% of logged writes.
- **Parity with the solver's Python replay.** On the same logs, the two agree within 0.3% on every policy total, and the second-half savings match to one decimal. The small gap comes from one deliberate change: the TypeScript port never reuses more tokens than the current request holds.
- **Unit tests.** 17 hand-computed cases in `audit/tests/cache-audit.test.ts`. Breaking the ping refresh makes 2 of them fail; letting a 1-hour request reuse a 5-minute entry makes 1 fail. That second rule is an assumption the billing probe settles, and no shipped policy reaches it, because a pause long enough to switch TTL has already expired the 5-minute entry.

The council report of 2026-12-02 gave 33.0% and 29.2% for F. Today's numbers are lower because the log window moved: Claude Code deletes old transcripts, and 4 newer days were added.

The audit also found that switching models mid-session cost $215 in rewrites over the window, since each model has its own cache. That is a finding for the audit's output, not for the controller.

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
| 1 | `echoregent audit` with the replay check | Done 2026-12-06: reproduces the solver's numbers within 0.3% |
| 2 | TTL rewrite, hash gate and header pass-through in the proxy; billing-probe script | Stage 1 passes all 8 checks |
| 3 | Ping scheduler, cap fitting, ping budget, cancel on new request | A 24-hour soak with zero hash mismatches |
| 4 | Stage 2; publish the audit with its result as the headline | The stage 2 rule is applied as written |
| 5-6 | Codex Responses support, stage 3 | Stage 3 report published with every row |
| 7+ | Backup: deterministic folding of build and test output | Its own offline gate: under 5% of weighted spend means stop |

## What would make this wrong

- **Most of the saving is a native setting.** 27.4 of the 32.1 points come from one env var. If stage 2 shows F within 1 point of B, the controller adds nothing a user cannot get alone.
- **One user's timing.** Capping every context at 150k tokens keeps the ranking (B 20.0%, F 25.0% in the solver's run), but nobody else's pause pattern has been measured.
- **Anthropic can change the default.** It already gives subscriptions the 1-hour cache.
- **Pings spend money while the user is away.** Kompressor chose not to send them for that reason. The budget cap and the meter must make this visible.
- **The replay models conversations as append-only.** It assumes Claude Code's breakpoint sits on the last block. The replay check supports this for the policy the logs used, and no log shows a 5-minute main thread directly.

## Not in scope

Content compression, memory, the reader adapter, effort or model changes. Each changes what the model reads or how it reasons, so each needs the task-level rule and its own decision.
