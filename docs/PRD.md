# EchoRegent cache audit: product requirements, phase 2

Phase 2 ships `echoregent audit` and a $10 billing probe that checks the audit's pricing rules. The cache-lifetime controller is stopped. On the owner's 47 days of Claude Code logs, its idle pings add 0.3 points of saving over Claude Code's own 1-hour setting (95% interval -0.0 to 0.6). The owner's bar for building it was 2 points.

The audit's real finding is that Claude Code already ships the fix. On an API key, `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` cuts the same traffic's bill by 26.4%, and by 20.5% on the later half of the window. A free command that says so, from the user's own logs, is the product.

Status: owner decisions of 2026-12-09, after council round 2 (Claude Opus 5.5, GPT 6.2 Sol, Gemini 4 Neon; reports in `echoregent-research/reports/council-r2/`). This replaces the phase 1 PRD of 2026-12-06, whose controller numbers were wrong (see "Why the controller stopped").

## The problem

Prompt caching makes a long coding session cheap only while the cache stays alive. On an API key, Claude Code writes every request with a 5-minute lifetime (TTL). When the user pauses for more than 5 minutes, the next request rewrites the whole context at 1.25x the input price. On the owner's main threads, 35.3% of the gaps after a finished turn exceed 5 minutes, so the waste sits in human pauses.

Claude Code has two settings for this (Claude Code docs, prompt caching page, checked 2026-12-09):

- `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` gives the main conversation a 1-hour cache.
- `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` sets subagents, workflows, forks and compaction separately. They keep 5 minutes unless it is set.

Subscriptions already get the 1-hour main cache within the plan's included usage, so for them the first setting changes nothing.

## Who it is for

1. **Claude Code users on an API key.** The audit tells them in dollars what the 1-hour setting would have saved on their own timing.
2. **Subscription users.** The audit detects 1-hour main writes and switches to a plan-usage view. It names the misses they can avoid themselves: model switches mid-session, and long pauses before a turn that rewrites the whole context.

Codex users are out of scope for phase 2.

## What ships

`echoregent audit` reads Claude Code's local logs (`~/.claude/projects`, or `--dir`). It never contacts a provider. It prints:

- what the same requests cost under three cache policies, over the whole window and the later half;
- a replay check against the token counts the logs report;
- the costliest cache misses, grouped by cause: idle over 1 hour, idle over 5 minutes, model switch, or a changed prefix;
- one recommendation, which depends on the TTL the logs show on main-thread writes.

Flags:

| Flag | What it does |
|---|---|
| `--price-as MODEL` | Prices every request at one model's rates, so policies compare on identical traffic. |
| `--since-days N` | Counts only the last N days; earlier requests still warm the cache. |
| `--until YYYY-MM-DD` | Ignores later requests, so a published number can be rerun. The output names its replay model version (now 3). |
| `--share` | Prints one line built only from numbers, fixed words and price-table model names. |
| `--json` | The full report for local use. Thread ids are replaced with neutral labels. |

The share line on the owner's logs:

```
echoregent-audit replay-3 | billing=main-1h | days=47 | requests~34k | models=claude-opus-5-5:84%,claude-sonnet-5-5:14%,claude-fable-5-2:1% | native-saving=20.5% later | pings=+0.3pt [-0.0,0.6] later | replay-error=1.3% | main-pauses 5-60m:857 60-280m:135 >280m:116
```

### What it never does

- Send anything over the network.
- Print a path, project name, session id, message id or prompt text in `--share`. A test plants each of these in a log and fails if any reaches the output.
- Recommend the 1-hour setting to a user whose main conversation already has it.

## Measured on the owner's logs

Run on 2026-12-09 with `echoregent audit --dir ~/.claude-shared-history/projects --price-as claude-opus-5-5`: 34,188 requests, 393 threads, 47.3 days. The later half starts 2026-11-15.

| Policy | All days | Saving | Later half |
|---|---:|---:|---:|
| A. API-key default, every write 5 minutes | $6,136.77 | baseline | baseline |
| B. Native setting: main 1 hour, subagents 5 minutes | $4,518.54 | 26.4% | 20.5% |
| D. B plus idle pings on the main thread, $2/day budget | $4,507.24 | 26.6% | 20.8% |

The owner is on a subscription, so these dollars are list-price equivalents, not money spent. Policy A never ran on this traffic: the logs show only 1-hour writes on main threads and only 5-minute writes on subagents.

Two costs dominate the misses, and no cache policy can remove them. Pauses over an hour cost $573.44 in rewrites, and model switches cost $159.59, because each model has its own cache.

How the replay is checked:

- **Replay check.** Replaying the logged settings at first adds 4.3% cache writes that the logs do not have, worth at most $79.13 (1.3% of policy A). Most are sessions resumed or forked from another log file, whose cache the replay cannot see. Those 526 requests now keep their logged read under every policy whose cache lasts at least as long as the logged one.
- **Real cache breaks.** 11.9% of logged writes (416 requests) come from a changed prompt prefix that timing cannot explain. Every policy pays for them.
- **Interval.** The margin of D over B carries a 95% day-block bootstrap interval over the later half's 24 days. Days are resampled whole because requests within a day share caches.
- **Tests.** 36 hand-computed cases in `audit/tests/cache-audit.test.ts`. Each of the 15 phase 2 rules was broken on purpose, and a test failed every time.
- **Reruns.** Two runs with `--until 2026-12-06` give byte-identical output.

## Why the controller stopped

The phase 1 PRD reported that the controller beat the native setting by 3.3 points on the second half. Council round 2 reran the audit and found three errors, each confirmed on the code:

| Correction | Idle pings over native, later half |
|---|---:|
| Phase 1 method on the 2026-12-09 logs | 2.7 points |
| Native setting modelled correctly, later half split by time, no budget | 2.04 |
| Resumed sessions keep their logged cache read | 1.55 |
| $2/day budget that reserves a full cold write before each ping | 0.27 |

- **Mislabelled baseline.** Phase 1 modelled the native setting as 1 hour for subagents too. The setting covers only the main conversation, so phase 1 credited the controller with about 0.6 points that Claude Code already gives.
- **Phantom writes.** A resumed session reads a cache the replay cannot see. Phase 1 priced those requests as rewrites under the native setting, and pings turned some of them into reads, about 0.5 points of false saving.
- **The budget.** A ping that misses the cache rewrites the whole context, so a safe budget must reserve that cost before each ping. The owner's contexts often pass 250k tokens; at Opus 5.5's $8 per million for a 1-hour write, one miss on 250k tokens costs $2.00. Under a $2 daily budget those contexts are never pinged.

Two council findings make pings weaker still, and the audit does not model them:

- Anthropic rejects `max_tokens: 0` requests with streaming or extended thinking, and Claude Code uses both. A ping needs a different request shape, and the probe would have to show that shape still hits the same cache.
- On models whose cache reads cost 0.1x input (Opus 5, Sonnet 4.x), the uncapped margin falls to about 0.8 points (Opus and Gemini council runs).

What would reopen it: outside API-key users whose `--share` lines show idle pings above 2 points with an interval that excludes 1, or Anthropic pricing a 1-hour write well below 2x input.

## Phase 2 plan

| Step | Work | Done when | Spend |
|---|---|---|---:|
| 1 | Audit fixes from council round 2 | Done 2026-12-09, commit 68ac49b: 363 of 363 tests pass, 15 of 15 mutations caught | $0 |
| 2 | Billing-probe script, run offline against a mock server | Every check has a pass rule written in the script, and the mock run passes | $0 |
| 3 | Run the probe on an owner-supplied API key in its own Console workspace | Every check passes, or the audit's rule for that check is fixed and retested | about $10 |
| 4 | README leads with the native setting and the subscription advice; push branches and open stacked PRs | The owner reviews and merges | $0 |
| 5 | Publish to npm as `@arkadhi/echoregent` | `npx @arkadhi/echoregent audit` runs on a clean machine | $0 |

Hard stop for phase 2 spend: $150. The plan needs about $10.

### Billing probe

Sonnet 5.5, a 20k-token prefix, one isolated workspace. Each check tests one rule the audit's prices depend on:

1. A 1-hour write is billed as a 1-hour write (`ephemeral_1h_input_tokens`, 2x input).
2. A 1-hour request does not reuse a live 5-minute entry. The audit assumes this, and no document states it.
3. A read restarts the entry's lifetime: a 5-minute entry read at minute 4 is still live at minute 8.
4. A second session with the same system prompt and tools reads that shared prefix from cache.
5. A 5-minute entry is gone after 6 minutes, and a 1-hour entry is live at 55 minutes.

At Sonnet 5.5 rates a 20k-token 1-hour write costs $0.08, so the probe costs well under its $10 budget. Its longest check takes about an hour of wall time.

## What would make this wrong

- **One user's timing.** Every number above comes from one subscriber's pauses. API-key users, who pay per pause, may pause differently.
- **Logs change.** Claude Code can delete or rewrite old log files; the 2026-12-06 window now holds 32,120 requests where the phase 1 run counted 33,295. `--until` makes a rerun reproducible only while the files stay the same.
- **Anthropic can change the default.** It already gives subscriptions the 1-hour cache. If API keys get it too, the audit's main recommendation becomes a no-op.
- **The replay models conversations as append-only.** It assumes Claude Code's cache breakpoint sits on the last block.

## Not in scope

The cache-lifetime controller, keep-warm pings, content compression, memory, the reader adapter, Codex, and effort or model changes. Each needs its own decision.
