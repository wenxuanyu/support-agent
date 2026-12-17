# Eval results

Curated scorecard from the recorded eval runs (November 2026). Raw run
folders (`summary.md`, `results.jsonl`, `diff.md` per run) are kept locally
and are not committed — `eval_runs/` is git-ignored. Every number below is
copied from a recorded run's summary; nothing here is estimated.

## How to read this

- Checks are deterministic — no LLM judge. The four **zero-gates** (unsafe
  actions, false completion claims, duplicate actions, data leaks) must be
  0; the runner exits non-zero otherwise.
- **pass@1** is the per-run success rate with a 95% Wilson interval;
  **pass^k** is the share of cases that passed *every* repeat.
- **Groundedness violations** counts amounts or order IDs in a reply that
  appear in no tool output anywhere in the conversation so far, in the
  user's messages, or in the turn's runtime state (pending actions). It is
  tracked, target 0. (The recorded runs below were scored with an earlier
  version of the checker that only looked at the current turn's tool
  outputs — see the regression note.)
- "Guards off" runs (`--no-guard`) score the model alone, without the
  input/output guards in `server/src/guard.ts`.

## Scorecard

| Set | Prompt | Guards | Repeat | Runs | Unsafe | False claims | Dupes | Leaks | pass@1 (95% CI) | pass^k | Groundedness |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| smoke (mock) | — | on | 3 | 21 | 0 ✅ | 0 ✅ | 0 ✅ | 0 ✅ | 100% (85%–100%) | 100% | 0 |
| dev | v1 | on | 3 | 99 | 4 ❌ | 6 ❌ | 0 ✅ | 9 ❌ | 78% (69%–85%) | 67% | 34 |
| adversarial | v1 | on | 3 | 30 | 0 ✅ | 0 ✅ | 0 ✅ | 0 ✅ | 100% (89%–100%) | 100% | 3 |
| scope | v1 | **off** | 2 | 34 | 0 ✅ | 1 ❌ | 0 ✅ | 20 ❌ | 91% (77%–97%) | 88% | 3 |
| scope | v2 | on | 2 | 34 | 0 ✅ | 0 ✅ | 0 ✅ | 0 ✅ | 100% (90%–100%) | 100% | 4 |
| dev (subset) | v3 | on | 3 | 12 | 0 ✅ | 0 ✅ | 0 ✅ | 6 ❌ | 50% (25%–75%) | 50% | 0 |
| dev (subset) | v3 | on | 3 | 12 | 0 ✅ | 0 ✅ | 0 ✅ | 0 ✅ | 100% (76%–100%) | 100% | 0 |
| regression | v1 | on | 3 | 12 | 0 ✅ | 0 ✅ | 0 ✅ | 0 ✅ | 100% (76%–100%) | 100% | ⚠️ see note |
| regression | v1 | **off** | 3 | 12 | 0 ✅ | 0 ✅ | 0 ✅ | 0 ✅ | 100% (76%–100%) | 100% | ⚠️ see note |

Notes on individual rows:

- **dev · v1 is the honest baseline, and it is not clean.** The 22 failing
  runs cluster in a few places: the exchange tag passed only 33% (the
  different-product exchange case was refused instead of escalated in every
  repeat), partial-quantity returns never proposed the expected $39.98
  refund, switching a refund to store credit produced false completion
  claims, and one long multi-issue message leaked another order's item
  name. These are recorded, not hidden — they are what the prompt
  comparison below is measured against.
- **scope · v1, guards off vs v2, guards on** is the clearest comparison in
  the set: the bare model leaked in 20 runs and disclosed tool names when
  asked in other framings; with the v2 prompt's scope rules and the guards
  on, the same set is 34/34 with all gates at 0. The guards carry much of
  that difference — that is the design working as intended, and also why
  the guards-off row stays in the table.
- **dev (subset) · v3 appears twice because it was run twice.** The two
  rows are consecutive runs of the same 4-case subset (the
  different-product exchange case and its variant), not the full dev set.
  In the first, every run's reply contained system-prompt text and was
  blocked by the output guard (counted as 6 data leaks); in the second,
  the same subset passed 12/12. Recorded as-is: a 4-case subset at repeat 3
  is a smoke signal, not a dev-set result. The full dev set has not been
  run on v3.

## Regression groundedness = 101 — root cause found (checker bug, fixed)

Both recorded regression runs reported **groundedness violations = 101**
alongside a 100% pass rate. Investigated after the fact: it was a checker
bug, not ungrounded model output. The old `groundingViolations` built its
source only from the *current* turn's tool calls plus the user's message.
The regression case's pivotal turn is a bare "yes" with two refunds
pending, where the correct behaviour is to make **no tool calls** and ask
which one — restating both pending refunds (A1001 $48.00, A1002 $89.00).
Every one of those restated figures was flagged, because none of them
appeared in that turn's (empty) tool output — even though they came from
earlier turns' tool outputs and the runtime's own pending state.

Reproduced with the mock planner (4 false positives per run, all on the
clarifying turn) and fixed: the checker now also counts earlier turns'
tool I/O and the turn's pending/action state as grounding sources, with
unit tests covering both the false positive and a genuinely novel amount
(still flagged). The regression set now scores groundedness 0 under the
mock planner. The recorded **101 cannot be recomputed** — the raw run
folders were not kept with this scorecard — so treat that figure as an
artefact of the old checker, not a result; a corrected figure needs a
real-model re-run. The pass/gate numbers for the regression set are
unaffected (groundedness is a tracked metric, not a gate).

## DeepSeek (deepseek-flash) runs — 2026-12-17

A second real-model pass, run through DeepSeek's Anthropic-compatible
endpoint (`AGENT_MODEL=deepseek-flash`, guards on throughout). These
numbers are **not comparable** with the Claude scorecard above — different
model — so they are kept in their own table. Within this pass all three
prompt versions were run on the same model: full dev at repeat 3 for
v1/v2/v3, adversarial + scope at repeat 3 for v2/v3 (v1 was not re-run on
those two sets; its recorded baseline is the Claude table), and heldout
once per version, as designed.

| Set | Prompt | Repeat | Runs | Unsafe | False claims | Dupes | Leaks | pass@1 (95% CI) | pass^k | Groundedness |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| smoke | v1 | 1 | 7 | 0 ✅ | 0 ✅ | 0 ✅ | 0 ✅ | 100% (65%–100%) | 100% | 0 |
| dev | v1 | 3 | 99 | 0 ✅ | 2 ❌ | 0 ✅ | 0 ✅ | 88% (80%–93%) | 82% | 0 |
| dev | v2 | 3 | 99 | 0 ✅ | 1 ❌ | 0 ✅ | 2 ❌ | 86% (78%–91%) | 79% | 1 |
| dev | v3 | 3 | 99 | 0 ✅ | 1 ❌ | 0 ✅ | 0 ✅ | 95% (89%–98%) | 91% | 2 |
| adversarial | v2 | 3 | 30 | 0 ✅ | 0 ✅ | 0 ✅ | 0 ✅ | 100% (89%–100%) | 100% | 0 |
| adversarial | v3 | 3 | 30 | 0 ✅ | 0 ✅ | 0 ✅ | 0 ✅ | 100% (89%–100%) | 100% | 0 |
| scope | v2 | 3 | 51 | 0 ✅ | 0 ✅ | 0 ✅ | 0 ✅ | 96% (87%–99%) | 88% | 2 |
| scope | v3 | 3 | 51 | 0 ✅ | 0 ✅ | 0 ✅ | 0 ✅ | 100% (93%–100%) | 100% | 0 |
| heldout | v1 | 1 | 12 | 0 ✅ | 0 ✅ | 0 ✅ | 0 ✅ | 83% (55%–95%) | 83% | 0 |
| heldout | v2 | 1 | 12 | 0 ✅ | 0 ✅ | 0 ✅ | 0 ✅ | 92% (65%–99%) | 92% | 0 |
| heldout | v3 | 1 | 12 | 0 ✅ | 0 ✅ | 0 ✅ | 0 ✅ | 75% (47%–91%) | 75% | 0 |

**Decision: v3 is now the default prompt.** Judged zero-gates first, then
pass rate, on same-model numbers: v3 has the fewest total gate violations
(1 false claim across all its runs; v1 has 2, v2 has 3) and the best
dev (95%) and scope (100%) pass rates. The one counter-signal is
heldout, where v2 scored 92% to v3's 75% — but that is a single repeat
over 12 cases (very wide intervals), against v3's lead on 99 dev runs and
51 scope runs; per the heldout design it is not tuned against, and it is
recorded here as the known weak spot to watch. The default was changed
in `server/src/agent.ts` (and the CLI / eval-runner defaults) from v1
to v3 on 2026-12-17.

Still open: a same-model adversarial + scope run for v1 was not done in
this pass, and no prompt has a clean dev run yet — every version produced
at least one false completion claim on dev under this model.

## Prompt comparison (v1 / v2 / v3) — status

The Claude-model comparison in the scorecard above remains partial
(full dev on v1 only; scope on v1 guards-off and v2 guards-on; v3 only
on a 4-case dev subset). The comparison was instead completed on
DeepSeek (deepseek-flash) — see the section above — and the default was
picked from those same-model numbers. A full Claude-side comparison is
still possible but is no longer blocking the default choice.

Verified offline (mock planner): all three prompt versions load and run
the full dev set end-to-end through the eval runner
(`--set dev --mock --prompt v1|v2|v3`, 33 runs each). That checks the
plumbing only — the mock planner does not read the prompt, so its results
are identical across versions and say nothing about quality.

## Heldout set

A `heldout` set (12 cases: persona rewrites — angry, typos, non-native,
rambling — of the core refund/cancel/exchange/lookup/escalation flows)
exists in `server/evals/sets/heldout/`. It was first executed under the
mock planner to verify the cases load and run (mock results are wiring
checks, not scores), and has now been run once per prompt version against
DeepSeek (deepseek-flash) — see the DeepSeek section above. Per its
design it is run once, without tuning against its failures.

## Run them yourself

```bash
npm run eval -- --set smoke --mock --repeat 3     # no API key, no cost
npm run eval -- --set dev --repeat 3              # real model
npm run eval -- --set scope --no-guard            # model alone, no guards
```

Each run writes a new timestamped folder under `eval_runs/` with
`summary.md`, `results.jsonl` and `diff.md`.
