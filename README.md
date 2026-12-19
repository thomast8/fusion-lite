# Fusion Lite

A two-model coding mode for Amp, after Cognition's Devin Fusion idea. A frontier **lead** plans, decides, reviews, and accepts. A cheaper **sidekick** explores, implements, writes tests, and runs builds in its own persistent child thread.

When a Sidekick, Scout, or Reviewer starts, the lead shares a link to its thread in a progress message. Tap the link to follow the worker in Amp. If the router switches workers, the lead shares the new thread too.

For a quick update, tap the button above the composer, such as **Scout · Terra · 15s**. Tap again to switch from the latest activity back to the model and elapsed time. Both views update every five seconds.

When the lead collects a report, Fusion Lite archives the idle Scout that completed the task or the Reviewer that delivered a verdict, including a request for changes. A reusable Sidekick stays available for follow-ups until another Sidekick replaces it. Failed, blocked, and incomplete workers stay visible. You can still open archived threads from their links in the conversation.

Read the [experiment results](EXPERIMENTS.md) for the routing comparison, subscription runs, and the cross-Orb memory failure and fix.

| Role | Default | Billed through |
| --- | --- | --- |
| Lead | `openai/gpt-6.3-astra`, effort `high` | ChatGPT subscription |
| Sidekick roster, weakest first | `luna` GPT-6 Luna, `haiku` Haiku 5.5, `terra` GPT-6.1 Terra (default), `sonnet` Sonnet 5.5, `sol` GPT-6.2 Sol, `astra` GPT-6.3 Astra | ChatGPT or Claude subscription |
| Preferred reviewer | `anthropic/claude-opus-5-5`, effort `high` | Claude subscription |
| Router | `typesafe/jev` decision model | Amp credits, about $0.04 per million input tokens |

Each roster entry carries a `use` description of its strengths, drawn from Amp's model guidance and December 2026 evaluations (Ramp SWE-Bench v2, Vals Terminal-Bench 4.1). When two models fit equally well, the router prefers the higher `speed` rating. These ratings are estimates, not benchmark results. Fable 5.2 is not in the default roster because the tested Claude subscription did not include it.

**Workers require a subscription by default.** Before delegating or reviewing, Fusion Lite checks `amp usage` and skips a provider when all its reported subscriptions have a zero limit with a future reset. Usage can be stale or unavailable. The plugin caches the shortlist for up to ten minutes but checks the selected model's actual billing route on each delegation. It excludes the active lead model. If no eligible worker remains, it refuses the task.

If an automatically chosen sidekick hits a quota error on its first pass, Fusion Lite can use its one retry on another eligible provider. The replacement sees the same checkout and instructions to inspect partial work, not the old transcript. Timeouts, cancellation and explicit tier requests do not trigger quota retries. A running lead cannot switch providers automatically. Check [Model Routing](https://ampcode.com/settings/model-routing) before selecting a lead.

## Dynamic routing

Fusion Lite does not force a handoff. The lead decides per step whether to do work itself or call `fusion_delegate`, and a decision model routes each delegation, in the spirit of Devin Fusion's mid-session classifiers:

- **On each brief**, Jev reads the lead's reason for delegating alongside the task and checks what the worker still needs to figure out. A large port with a working reference and parity tests favors Sol. A race with an unknown cause can justify Astra even in one file. Jev advises the lead to keep unresolved product or architecture decisions at a keep score of 70% or more. The lead can override with `tier`.
- **On each report**, Jev decides to accept, escalate, or reclaim. Below 50% confidence it defers to the sidekick's own STATUS line. `escalate` retries once on the next tier within the same call, passing along the earlier report; `reclaim` hands the task back to the lead.
- **Switch points.** Changing a thread's model loses its prompt cache, so the sidekick moves to a fresh thread only when that is cheap or worth it: when its context reaches `switchContextTokens` (plugin-side compaction), when its cache has gone cold after `cacheColdMinutes` idle, or when escalating. The old sidekick writes a handoff summary for the new one. A downgrade waits until the cache is cold.

The lead's own model stays fixed for the thread; plugins cannot change it. Fusion Lite does not route reasoning effort. The lead defaults to `high`; the sidekicks use each model's Amp default.

## Learn from prior work

Fusion Lite grades a delegation at the end of the lead's turn. It saves the task excerpt (up to 600 characters), chosen model, outcome and model fit in the lead's **Fusion Lite precedents** artifact. It updates the same record if the next user message corrects the work. It never copies the worker transcript or report into this history.

On a new brief in an owner-only thread, the plugin checks the 20 most recently updated matching lead threads, each holding up to 40 examples. It sends up to five relevant examples to Jev without reopening a worker. History stays within the same Amp project as resolved from the checkout's `origin`. Non-Git threads use a separate personal pool. An unrecognized Git checkout uses only its local cache. Old worker labels and unscoped caches are not imported.

The artifact follows the lead thread's sharing settings. Sharing that thread can expose its saved task excerpts. Fusion Lite only writes and imports history in owner-only threads and skips artifacts that are no longer owner-only. Set `decisionModel` to `none` to stop decision calls.

## Install

For all projects and Orbs, copy the entire `fusion-lite/` directory into your Amp **User Plugins** repository and push there. Run `amp plugins repositories` to find that repository. To try it only in one checkout, copy the directory to `.amp/plugins/fusion-lite/` and reload Amp. Keep `index.ts`, `lib.ts`, `learning.ts`, and `config.json` together.

Link Claude and ChatGPT in Amp's model provider settings. Jev uses Amp credits by default; if you do not want that, set `decisionModel` to `none` before running Fusion Lite.

## Select it

Open **Other Models → Your Agents** in the model picker. Choose **Fusion Lite, GPT** (`fusion-lite-gpt`) for the configured lead, Astra 6.3 by default, or **Fusion Lite, Claude** (`fusion-lite-claude`) for Opus 5.5. Both use the configured lead effort. The same modes appear in the CLI selector.

For a single task, ask the lead to “use Sol for this implementation” or “have Sonnet review this change.” Both tools accept a roster name via `tier`. Ask for `fusion_status` to see the current lead, quota signals and recent assignments. Persistent roster changes still use the config file.

## Configure

Edit `config.json` beside `index.ts` in your User Plugins repository, then push. Every tool call rereads the file, and new threads pick up the lead change. All keys are optional; invalid values fall back to the default and appear as warnings in `fusion_status`.

| Key | Meaning |
| --- | --- |
| `leadModel`, `leadEffort` | Lead model and reasoning effort |
| `tiers` | Sidekick roster, weakest first: `name`, `model`, `use` (what the model is good for), `pushback` (whether it may challenge the plan), optional `speed` (integer 1–10, with 10 fastest), and optional `effort`. The router uses speed only as a tiebreaker. Efforts are omitted by default. |
| `defaultTier` | Tier used when the router is off or fails |
| `decisionModel` | `typesafe/jev`, `openai/gpt-6-luna`, `google-vertex/gemini-decision-1`, or `none` for rules only |
| `switchContextTokens` | Context size that triggers a sidekick handoff (100000) |
| `cacheColdMinutes` | Idle time after which a model switch is free (5) |
| `reviewerModel`, `reviewerEffort` | Preferred independent reviewer and its effort |
| `allowPaidFallback` | `false` (default) refuses to start a worker on a model that Amp credits or a pay-per-token API key would serve |
| `timeoutMinutes` | Longest single worker turn before it is cancelled (20) |
| `maxParallel` | Concurrent worker turns per lead thread (3) |
| `maxRetries` | Unsuccessful re-delegations of one task label (2) |

Run `amp plugins show-agent-options` for valid model IDs and efforts. Where a client exposes plugin settings, `fusionLite.<key>` entries in Amp settings override `config.json`. Orbs currently expose none, so use the file.

## Tools the lead gets

- `fusion_delegate` (always visible): brief the sidekick with task, reason, label, files, constraints, and acceptance criteria. Writing tasks can reuse one persistent sidekick thread per lead while the plugin process stays connected. After a reload, the next task starts a fresh worker. Only one writing task runs at a time; `readOnly: true` tasks run in parallel in fresh scout threads with edit tools excluded.
- `fusion_review` (deferred, through `tool_search`/`code_exec`): one independent review for high-risk changes. If the preferred reviewer is the lead or is unavailable, try the Astra, Sol and Sonnet tiers in descending roster order. This can use a different model from the same provider. An explicit reviewer tier disables fallback.
- `fusion_wait` (always visible): both launch tools return a thread link and a single-use `runId` once the worker accepts the brief. Share the link, then wait with that ID for the report or review verdict, timing, and token usage. If a replacement starts, share its link and wait with the new ID.
- `fusion_status` (deferred): model assignments, routing checks, the persistent sidekick, and a ledger of every delegation with reason, outcome, escalation, attempt, time, and tokens. `cost: true` adds Amp-billed cost per worker thread.

The lead mode removes `Task` and `create_thread`, so all bulk work goes through the sidekick.

## Safety rails

- **Router billing.** Decision-model calls bill Amp credits, not subscriptions. If they fail, for example with no credits, routing falls back to rules.
- **Billing guard.** Before starting workers, the plugin checks routing with `amp config model-providers check-access`. This check sends a tiny inference through normal routing and can itself use Amp credits. The plugin refuses to start a worker if its check points to Amp credits or an API key, unless `allowPaidFallback` is true. This preflight does not lock future routing or govern the lead's billing. Use Amp's workspace billing controls if you need a hard block.
- **No recursion.** Workers cannot see `fusion_*`, `Task`, `create_thread`, `send_thread_message`, or `wait_for_threads`, and `fusion_delegate` refuses any call from a worker thread.
- **Bounded work.** Timeouts cancel the worker turn and report it. Retries per label are capped, and a `done` report resets the count. Concurrency is capped per lead thread.

## Where it runs

Workers are created with the default `local` executor, which means on the same machine as the plugin: your laptop in the CLI, or the thread's orb. They therefore share the lead's checkout and see its uncommitted changes with no sync step. A Mac satellite belongs to one thread, so the sidekick cannot use the lead's Mac; keep Xcode and simulator work with the lead or ask the sidekick to start its own.

## Supported by the SDK versus not

| Works with the plugin API alone | Needs more infrastructure |
| --- | --- |
| Custom lead mode in the picker (`createAgent`, `registerAgentMode`) | Per-thread dollar cost of subscription usage: Amp does not price it |
| Persistent child threads, parent links, cancel, wait | Model routing per tool call within one thread |
| Per-agent model, effort, and tool lists | A hard block on Amp credits: only workspace admins can set *Block Amp-Billed Inference* |
| Token usage per worker turn from thread messages | Sharing one Mac satellite between threads |
| Routing check through the Amp CLI | Plugin settings UI in orbs (hence `config.json`) |

## Files

- `index.ts`: mode, tools, guards, ledger.
- `lib.ts`: pure helpers. `lib.test.ts`: run `bun test` in this directory.
- `learning.ts`: records and discovers private lead-thread artifacts through Amp tools.
- `config.json`: your settings.
- Runtime state in the plugin cache directory: `sidekicks.json` (lead to sidekick thread), `ledger.jsonl`, and `examples-<lead ID>.json` (local precedent cache).
