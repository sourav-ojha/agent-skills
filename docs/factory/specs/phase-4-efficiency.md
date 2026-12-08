# Phase 4 spec: cost per feature (efficiency)

Status: revision 2, 2026-12-08. Revision 2 answers one adversarial review (rulings at the end). Re-specifies the roadmap's Phase 4 outline using numbers we now have. Decisions and assumptions are marked; nobody was available to answer questions.
Parent: [roadmap](../roadmap.md). Inputs: run records (`.skill-runs/factory-runs.jsonl`, `si runs-factory`), `skill-insights`, Phase 1b Stage B token totals, Phase 1d profile ([phase-1d-project-adopt.md](phase-1d-project-adopt.md)).

## Why

Measured today: the UI evaluator costs about 2.2M tokens for a 37-case run (roughly 60k per case, two sessions per scenario); a feature budget default is 3M tokens; Stage B post-tuning spend was about 8.8M. On a real repo the builder also pays an orientation cost per feature (reading rules, finding commands, exploring layout) and a full-suite cost per check. None of this is measured per stage yet, so we cannot say where the tokens go.

Goal: cut median tokens per merged feature by at least 25% over at least 10 features with the verified-pass rate within 5 points (the roadmap exit), without weakening a gate.

## Goals

- **Measure first.** Attribute tokens per stage (orient, build, test, review, scenario author, evaluator, fix loops) per feature, from transcripts, with at least 90% attributed. Without this no later claim counts.
- **Remove orientation cost** with the Phase 1d profile and a per-commit repo map.
- **Route models by stage** (cheap for mechanical steps, strong for design and judgement), using measured verified-pass rate per route.
- **Run the cheap checks first and the expensive ones once.** Quick tier (typecheck, lint, affected tests) per step; the full suite and the evaluator only at the end; stop a fix loop that is not converging.
- **Cut evaluator spend** without losing catch rate: skip the second session when the first is a clear fail (already done), skip UI scenarios when no UI file or shared component changed (path-to-scenario map), cap steps per scenario.
- **Show the cost before the run** (preflight estimate recalibrated from run records) and stop at a budget with a clear reason.

## Non-goals

- Third-party token compressors, graph or LSP navigation tools (only if measurement shows navigation dominates), changing the verification gates to save tokens.

## Anti-goals

- No saving that lowers catch rate: every change is gated on the held-out bench staying within its recorded interval.
- No hidden state across features that makes results irreproducible: caches are keyed by commit and config hash and are safe to delete.

## Design

1. **Stage attribution.** Session roles today are only `builder`, `author` and `evaluator` (`runrecord.mjs:93`); orient, check, review and fix all happen inside builder sessions, and the driver has no review step. So: record the **brief kind** per session (`build`, `fix`, `continue`) in run records (new validated field), and attribute builder-internal stages (orient, check) by transcript heuristics in `skill-insights`. `si runs-factory` reports medians and p90 per role and brief kind. The 90% attribution rule decides whether this is good enough.
2. **Repo map cache.** The driver builds `repo-map.json` per base commit (file tree, exports by file, test-to-source map, owners of rules from the profile) outside the repo, and hands the builder the path; invalidated on a new base commit. Builder reads this instead of exploring.
3. **Model routing** scoped to what exists: `verification.model` per role (`config.mjs:52,236`) plus the implementer's own tier routing (roadmap Phase 4). No new `routing` key (the config rejects unknown keys, `config.mjs:62`) unless the measurement shows a need, in which case it is added to the schema first. The benchmark compares routes on the same cases and keeps the cheapest within 5 points of verified-pass rate. Fix-loop escalation: one tier up after two failed rounds.
4. **Check tiers.** Quick tier on every builder step; full tier once before verification; verification only on the full-tier-green head. Affected-test selection from the repo map's test-to-source map; a miss rate is measured (a defect the full suite catches that the affected set missed) and must stay at 0 on the bench.
5. **Convergence stop.** A fix loop ends after N rounds or when two consecutive rounds fail the same check with the same symptom family; the feature goes to `awaiting_human` with the failure summary rather than spending to budget.
6. **Evaluator spend controls.** **No scenario is skipped for the feature under verification: its own criteria always run.** Skipping applies only to scenarios from earlier features (regression set), and only when a per-run **import closure** (computed on both base and head, so a builder-edited map cannot hide a dependency) proves the diff cannot reach the scenario's pages; the check **fails closed**: any changed file the closure does not cover (shared utils, barrel re-exports, CSS tokens, env, API, auth, layout, routing) runs everything. Cross-file regressions (a change in `lib/format.ts` reaching a page through a re-export) are seeded into the bench and must be caught. Per-scenario step cap; the second session still runs on pass.
7. **Preflight and budget.** `deliver init --dry-run` prints an estimate (median and p90 of the same-size features from the driver's records under `FACTORY_HOME/records`, `runrecord.mjs:60`, not the copy in the project dir) and the budget from config only.

## Exit criteria

1. Attribution at least 90% of transcript tokens on at least 10 recorded features.
2. Median tokens per merged feature down at least 25% against the pre-change baseline recorded first, verified-pass rate within 5 points, on at least 10 features (fixture bench features count; OffenFlow features count when run).
3. Bench catch rate for api/cli unchanged (every held-out defect caught) and ui within its recorded interval after each change.
4. Affected-test selection: zero misses on the bench's seeded cases.
5. Convergence stop beyond the existing `limits.max_fix_rounds` (`config.mjs:47`, enforced at `driver.mjs:105`): a seeded fix that fails the same check with the same family twice is handed to a human before 60% of the feature budget, earlier than the round cap would.

## Open points

- **Baseline.** Decision: record the baseline after Phase 1d lands, on at least 10 features of the same case mix (size-normalised by criteria count; fixture and OffenFlow features reported separately, never pooled), before enabling any change; otherwise the 25% claim is unfalsifiable and noisy.
- **Bench use.** Decision: selection of changes uses a **dev bench**; the sealed held-out set is run only at the phase exit, so it stays held out.
- **Cheap model reliability.** Assumption: a cheaper model is adequate for orient and mechanical edits; the routing bench proves or refutes per stage, and a refuted route is not shipped.

## Rulings on the adversarial review (revision 2)

C3 accepted: regression-set skipping is import-closure based, fail-closed, never applies to the feature's own criteria. I1 accepted: attribution uses brief kind plus transcripts; routing reuses existing keys. I3 and I4 accepted: baseline after 1d, dev bench versus sealed bench. Minor: preflight reads the driver records; exit 5 restated against `max_fix_rounds`.
