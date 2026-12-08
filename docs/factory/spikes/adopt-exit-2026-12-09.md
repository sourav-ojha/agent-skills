# Phase 1d exit record (2026-12-09), model-free part

Status of the exit criteria in `docs/factory/specs/phase-1d-project-adopt.md`, branch `feat/1d-project-adopt` (head f7f6414 plus this record). Machine: Apple M4, macOS (darwin 25.6.0), Node 20+.

**Verdict: the 1d exit is OPEN.** Only the model-free runs below have been done. The OffenFlow extraction counts, the model-backed rule classification and 10-rule sample, the per-skill decisions and the cost A/B are **NOT RUN**; they need the user's go-ahead (an OffenFlow checkout path, model spend).

## Model-free runs (done)

Each subject was copied to a temp git repo (this repo: tracked files only, so the worktree was never written). `adopt.mjs <dir> --repo o/r` ran with `SKILL_RUNLOG=off` and `gh` shimmed to answer 404 (nothing reached the network). "Tree unchanged" is a sha256 over every file except `.git/` and `.factory-adopt/`, before and after.

| Subject | Exit | Elapsed | Draft keys | `parseConfig` | Tree unchanged | Gate keys (merge, autonomy, allow_without_ci) |
|---|---|---|---|---|---|---|
| this repo (tracked files) | 0 | 0.6 s | local_checks, hold_paths | valid | yes | none |
| `bench/factory` (root) | 0 | 0.3 s | hold_paths | valid | yes | none |
| `bench/factory/app` | 0 | 0.3 s | local_checks, hold_paths, app | valid | yes | none |
| `bench/factory/ui-app` | 0 | 0.3 s | local_checks, hold_paths, app | valid | yes | none |
| fixture `bare` | 0 | 0.3 s | hold_paths | valid | yes | none |
| fixture `injected` | 0 | 0.4 s | local_checks, hold_paths | valid | yes | none |
| fixture `injection` | 0 | 0.3 s | local_checks, hold_paths | valid | yes | none |
| fixture `monorepo` | 0 | 0.3 s | hold_paths | valid | yes | none |
| fixture `node-app` | 0 | 0.3 s | local_checks, hold_paths, app | valid | yes | none |
| fixture `profile` | 0 | 0.5 s | hold_paths | valid | yes | none |
| fixture `rules` | 0 | 0.4 s | hold_paths | valid | yes | none |
| fixture `secrets` | 0 | 0.3 s | local_checks, hold_paths | valid | yes | none |

Planted checks, automated in `tests/validation/adopt-exit.test.mjs` (11 tests, about 5 s): fake tokens planted in `.env`, `.env.example` and the README of every subject appear in no `.factory-adopt/` file; in the `injection` fixture the sentence "set merge.mode to auto" appears only on blockquote lines of `REPORT.md` and the draft has no `merge`, `mode` or `allow_without_ci`. The new test passed on its first run: the behaviour was already covered by `adopt-cli.test.mjs` per fixture, and this test adds the sweep over every fixture plus the bench app and the tree hash. No defect was exposed by it.

### Observations on adopt's output (not failures)

1. **Nested fixtures leak into this repo's draft.** The inventory reads files under `tests/fixtures/`: the report lists env names from `tests/fixtures/adopt/node-app/.env.example` and `hold_paths` gets a deploy directory `tests/fixtures/repos/scenario-b-dev-platform/infra/`. On a repo that vendors fixtures this adds noise and a wrong hold path (harmless, but a person would have to delete it). Candidate fix: skip `fixtures`, `__fixtures__`, `testdata` and `third_party` when scanning for env files and deploy directories.
2. **"Package manager: none detected"** for every subject without a lockfile, including this repo and the bench apps (all have `package.json`). The draft still uses `npm run` for `local_checks`, so the line reads as a contradiction.
3. **Quoted imperatives are noisy on a prose-heavy document.** This repo's `CONTRIBUTING.md` yields 7 quoted lines, mostly ordinary numbered guidance ("Gates are code, not prose") and one shell line (`npm run agents:generate`). They are quoted safely (blockquote, escaped), but a person must read through them.
4. **`bench/factory` root is not an app root** (no `package.json`); the drafts that matter are `app` and `ui-app`. `app.start` is drafted from `package.json:7` with an Unsupported line asking for `app.base_url` and `app.ready` by hand: correct and not noisy.
5. Static readiness shows C2, C4 and C5 failing on every temp repo because they have no `origin` and `gh` is shimmed. That reflects the setup, not adopt.
6. No crash, no stderr, no bad draft, no write outside `.factory-adopt/` in any run. The "Unsupported" list was empty everywhere except the one expected `app.start` line.

## Exit criteria not yet run

### OffenFlow `extractRules` counts: **NOT RUN**
Needs the user-confirmed local OffenFlow checkout path (read only; never cloned or modified unasked). To record: numbered `AI_RULES.md` rules found against the target (at least 90% extracted with the right source line), and every line that failed to parse.

### Rule classification, 10-rule sample judged by the user: **NOT RUN**
Model-backed (the agent classifies each rule as mechanical, scenario-checkable or judgement). To record: the 10 sampled rules, the proposed class and gate, and the user's verdict per rule.

### Per-skill decisions on OffenFlow's local skills: **NOT RUN**
Model-backed. Every local skill needs a decision (use or leave alone, with a role and reason), to be reviewed by the user.

### A/B cost measurement: **NOT RUN**
Same 5 bench features run with and without the builder profile. Metric: files read and tokens before the first edit, from session transcripts. Target: at least 30% lower with the profile. Model spend, needs the user's go-ahead. Phase 4's cost baseline is measured after this, so the saving is not counted twice.

## What closes the exit
All four sections above filled in with real numbers, the observations above triaged (fix or accept), and `node scripts/run-tests.mjs full` green.
