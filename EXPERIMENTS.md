# Fusion Lite experiments

December 17–18, 2026 · Amp Orbs

**The revised router chose Sol instead of Astra in all three replays of a large, well-specified port.** A separate live test showed that a fresh Orb could send an exact prior outcome to Jev after the worker disconnected. Neither experiment measured whether the next implementation was better or cheaper.

## A large change and a hard decision need different signals

We replayed the same Android port brief with a working reference and explicit parity checks. The [revised router](https://github.com/thomast8/fusion-lite/commit/b335f7c) gave Jev the lead's reason for delegating and asked it to distinguish the amount of work from what the worker still had to figure out. Both versions called live Jev with all six worker tiers eligible. The harness simulated workers so implementation differences couldn't affect the comparison.

| Brief | Observed decision |
| --- | --- |
| Reference port, original router | GPT-6.3 Astra, 3 of 3 |
| Same port, revised router | GPT-6.2 Sol, 3 of 3, 98–99% reported confidence |
| One file, two plausible causes of a concurrency bug | Revised router chose Astra |
| Conflicting data-retention requirements with no approved policy | Revised router advised the lead to keep the decision |
| One specified label change | Revised router chose Luna when explicitly asked to route it |

Three replays of one brief test consistency on that brief. Jev's confidence is its own estimate, not a measured success rate. The replay allowed Astra as a worker. In normal use Fusion Lite excludes the active lead from the worker pool. **We haven't compared Astra and Sol as leads.** A useful comparison would run both on matched tasks and track first-pass acceptance, corrective edits, subscription usage and time to a verified result.

## Speed broke a tie in four of four calls

We gave Jev 1.14.0 the same TypeScript brief, no precedents and two candidates with identical task descriptions. We swapped only the speed ratings, then ran a fifth call with different task fit. Workers were simulated.

| Candidate A | Candidate B | Pick | Reported confidence |
| --- | --- | --- | --- |
| 1/10 | 10/10 | B twice | 92%, 88% |
| 10/10 | 1/10 | A twice | 96%, 96% |
| 1/10, implementation | 10/10, read-only exploration | A | 100% |

The hint influenced selection, and task fit could outweigh it. These ratings are estimates. The experiment measured no model's actual speed.

## A fresh Orb recovered the exact grade after disconnect

The first live attempt failed. The reader found worker labels, but Amp only allowed transcript access for connected threads. A cached example made the precedent count look positive even though the new example never arrived.

With the [storage fix](https://github.com/thomast8/fusion-lite/commit/f8e118b), the lead saved a compact example in an owner-only thread artifact when it graded a real Luna scout. A second Orb started with an empty cache and confirmed that the original worker transcript was unavailable. We routed a related task without forcing a tier and inspected the outgoing Jev request. It contained the exact saved ID, task excerpt, model, outcome (`success`) and fit (`overkill`). Jev chose Luna at 86% confidence.

This verifies retrieval across two no-project Orbs belonging to one owner. Project-specific discovery wasn't tested live. A controlled steering test replaced an earlier success with `partial` in the next request. Sharing the lead thread can expose its artifact; the plugin skips shared sources. Private examples and transcripts are omitted here.

## Live workers shared the checkout and retained context

The [original release](https://github.com/thomast8/fusion-lite/commit/dcd20bb) ran on Amp `0.0.1797523251-g6f595b` with Opus 5.5 as lead. The [default later changed to Astra](https://github.com/thomast8/fusion-lite/commit/a9fb8d6).

| Check | Observation |
| --- | --- |
| Direct answer | Opus answered a simple arithmetic question without a worker. |
| Interval implementation | Jev chose Terra at 64% confidence. Terra took 46 seconds, 7 inferences and 2,689 output tokens. The lead and Sonnet verifier saw identical file hashes and passed the same nine tests. |
| Independent correctness check | Another Orb compared the implementation with a discrete-set oracle. It passed 241 normalization and 58,081 subtraction cases, plus reversed and fractional endpoint checks. |
| Context reuse | Luna reported one export in 10 seconds, then remembered which remained in the same thread in 4 seconds. Terra recovered both in order from a handoff in 8 seconds. After reload a fresh Terra thread completed in 15 seconds. These were different tasks, not a speed comparison. |
| Subscription routing | Seven access checks passed across Claude and ChatGPT. Amp recorded $0.00 in worker inference for Terra, Sonnet and Haiku and $0.007 for Jev in the lead thread. That excludes subscription fees and doesn't guarantee future billing. |
| [Assignment display](https://github.com/thomast8/fusion-lite/commit/f9d9a69) | A later live scout displayed its Luna assignment on mobile and finished in 11 seconds with two ChatGPT requests. |

Controlled tests with simulated Amp responses covered competing writers, parallel scouts, recursion, paid-route refusal, timeout cancellation, one escalation and quota retry. Access checks can't lock the billing route of subsequent calls and can themselves incur credits. We didn't force a real provider timeout or test native compaction, local runners or macOS Satellites.

Run `bun test` from the repository root for the checked-in unit tests. They don't replay the live provider calls or the private task briefs.
