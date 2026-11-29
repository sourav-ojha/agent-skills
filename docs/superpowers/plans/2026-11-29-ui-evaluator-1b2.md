# Phase 1b.2 (UI evaluator, the deferred parts) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Finish Phase 1b: the five parts Slice 1 deferred (G6, readiness C10, the checkpoint, author-usage records, the re-hash at every start), then the UI benchmark and its acceptance run.

**Architecture:** Slice 1 (PRs 33, 34, 36) is on main: the tap, the browser sandbox role, the evaluator session, the checks, `runUiScenario`, run control and the author guidance. This plan adds five small, independent pieces on top of it, then the benchmark fixture (Task 6) and the budgeted real run (Task 7). The five pieces touch separate files, so Tasks 1 to 5 can be built in any order. Each task's exact test cases are in the **original plan** (`docs/superpowers/plans/2026-11-28-ui-evaluator.md`); this plan says which of them still stand, what changed since, and what is new.

**Tech Stack:** Node >= 22, ESM, zero dependencies, `node --test`. Real runs use the pinned `@playwright/mcp` 0.0.85 already installed under `~/.factory/tools/browser/0.0.85`.

**Spec:** `docs/factory/specs/phase-1b-ui-evaluator.md` (rev 3): U27, U31, U47, U48, U49, U50 and acceptance criteria 1 to 9. Original plan: `docs/superpowers/plans/2026-11-28-ui-evaluator.md` (Tasks 5, 8, 9, 10, 11, 13, 14).

## What is already true (do not redo)

- **Slice 0 is GO.** Measured: mean 7.9k tokens per evaluator session (max 10.4k), about 14 turns and 17 s. `EVALUATOR_ESTIMATE_TOKENS` is 25,000. The reply parser tolerates one short preface sentence and a bare fail entry. The decoy guidance in `core/prompts/evaluator.md` and `scenario-author.md` closed the JSON-dump and delete-only-in-page misses (spike doc, "Guard probe").
- **Caps measured in Slice 0:** 4M tokens for a Stage D day, 15M for a benchmark day, 5M for an evaluator-only run. `budgets.feature.verify_tokens` defaults to 2,000,000. About 60k `cache_read` tokens per session is reported separately.
- **Browser tools are installed** in `~/.factory` and `factory browser --check` passes. `FACTORY_HOME` must stay 34 bytes or fewer (Playwright's 103-byte socket path limit).
- **Test layout changed (PR 35).** Heavy test files are `*.cases.mjs` run as `*.sNofM.test.mjs` shards, and `npm run test:quick` skips the shards. A **new** test file should be small and normal (`name.test.mjs`); do not shard it. Tests that name an existing heavy file add cases to its `*.cases.mjs`. The whole suite is `npm run check` (about 8 min).
- **Not in the code yet** (verified by grep on main at `c751a27`): no `checkpoint.mjs`, no G6 (`G_ID`/`GID` are `/^G[1-5]$/` at `driver.mjs:34`, `runrecord.mjs:91`, `deliver.mjs:920` and `:952`), no readiness C10 (`readiness.mjs` stops at C9), no `author-usage.jsonl` (`usage.mjs:32` `verifyUsage` counts evaluator tokens only), and `factory.mjs:742` `browserNow` passes `rehash: false`.

## Global Constraints

- Zero dependencies, Node >= 22, ESM. `skills/**` core stays agent-neutral (`npm run validate`).
- **Fail by default.** A missing, corrupt, symlinked or mismatched checkpoint, author-usage line or probe is treated as absent. It never turns into `pass`, and it never throws out of the driver.
- The verdict file keeps 7 keys. Terminal output is states, IDs and counts only; briefs carry no page text, scenario text or evaluator output.
- Existing `api`, `cli` and Slice 1 `ui` behaviour is unchanged: the full suite stays green after every task.
- **Commits:** one per task, on a feature branch; trailer `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`. No push, PR or merge without the person's explicit word. Real runs (Task 7) need a go-ahead for the token budget.
- Real model and network use happens only in steps marked **Real run**. The suite never calls a model or downloads anything.

## Review Focus

1. **Checkpoint reuse after the evidence changed.** A checkpoint is reused only when `sha`, `scenarios_hash`, `criteria_hash` and `evaluator_hash` all match; a new commit, a re-approved scenario set, an edited evaluator prompt or a model switch (including the fallback model) must restart every run. Pinned in Task 3.
2. **A hostile or damaged checkpoint file.** A symlink, a truncated JSON, a file over 1 MiB or a wrong-typed field reads as "no checkpoint", never as a reused result. Pinned in Task 3.
3. **A truncated author-usage line.** A crash mid-append leaves a partial last line; the reader must skip it and still count the complete lines. Pinned in Task 4.
4. **G6 false positives.** `HeadlessChrome` in a test file, a removed line, a comment-only mention in docs, or `cdc_` as part of an ordinary identifier (`abcdc_x` is not a hit; the pattern uses a word boundary) must not hold a feature. Pinned in Task 1.
5. **C10 on an app that only works after a redirect to another origin or returns JSON at the entry page.** Both fail C10 (level 3), with a one-line reason; neither crashes the readiness run. Pinned in Task 2.

---

### Task 1: Anti-gaming G6, browser sniffing (U47)

**Files:**
- Modify: `skills/delivery-orchestrator/core/scripts/lib/antigaming.mjs` (G6 patterns, `HOLD_AT_BUILT`, `checkDiff`), `lib/driver.mjs:34` (`G_ID = /^G[1-6]$/`), `lib/runrecord.mjs:91` and `:103` (`GID`, `idList(..., 6)`), `deliver.mjs:920` and `:952` (id filters; the `--ids G1..G5` message becomes `G1..G6`).
- Test: `tests/validation/ui-antigaming-g6.test.mjs` (new). Existing G1 to G5 tests stay as they are, in `factory-antigaming.cases.mjs`.

**Interfaces:**
- Produces: `checkDiff(...)` may return `{ id: 'G6', files: string[] }`. G6 fires on **added, non-test** lines matching any of `navigator\.webdriver`, `HeadlessChrome`, `__playwright`, `__pwInitScripts`, `\bcdc_`; `userAgentData` with `brands` and `headless`; `/headless/i` within 80 characters of `userAgent`; and a bracket-access dodge of the first pattern (`navigator['webdriver']`, `navigator["webdriver"]`).
- G6 is in `HOLD_AT_BUILT` (PR opens, then holds at `pr_open`, like G4) and holds at merge. A person releases it with `deliver retry --note`.

- [ ] **Step 1: Write the failing tests** (the cases in the original plan's Task 8, plus the review-focus cases): each pattern fires in `src/`; none fires in a test file, on a removed line or on `abcdc_x`; the bracket dodge fires; the driver holds `antigaming` with `--ids G6`; `retry --note` releases it; the run record keeps `G6` in `antigaming`; the `hold --ids` message names `G1..G6`.
- [ ] **Step 2: Run** `node --test tests/validation/ui-antigaming-g6.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the patterns and widen the four id filters from `[1-5]` to `[1-6]`.
- [ ] **Step 4: Run** the new test, `npm run test:quick` and the `factory-antigaming`, `factory-driver` and `factory-runrecord` shards. Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): anti-gaming G6 for headless and webdriver sniffing`.

### Task 2: Readiness C10, UI page loads (U27)

**Files:**
- Modify: `skills/delivery-orchestrator/core/scripts/lib/readiness.mjs` (rows near `:20`, `computeLevel` near `:31`, a `want('C10')` block after C9 near `:359`, help text naming `app.ui`).
- Test: `tests/validation/ui-scenarios-readiness.test.mjs` (new).

**Interfaces:**
- Produces: row `{ id: 'C10', level: 4, runsCommands: true }`. It is `skip` when `app.ui` is `null` or C6 did not reach ready. Otherwise it sends `GET <base_url><entry>`, follows at most 3 **same-origin** redirects, and passes on a 2xx with `content-type: text/html`. It runs inside the C6 app start, unsandboxed like C6 to C8.
- `computeLevel`: `skip` or missing does not block level 4; `fail` gives level 3.

- [ ] **Step 1: Write the failing tests:** HTML entry passes; a JSON entry fails; a same-origin redirect passes; a redirect to another port or host fails; a 4th redirect fails; `app.ui: null` skips; level effects; the help line names `app.ui`; an entry that never answers fails within the existing readiness timeout without hanging the run.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Reuse the HTTP helper C6 uses for its own probe.
- [ ] **Step 4: Run** the new test, `tests/validation/factory-readiness.test.mjs` and `tests/validation/cli-scenarios-readiness.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): readiness C10 for UI apps`.

### Task 3: The checkpoint (U31)

**Files:**
- Create: `skills/delivery-orchestrator/core/scripts/lib/checkpoint.mjs`.
- Modify: `lib/verify.mjs` (read before the run loop near `:537`, write after each finished `ui` run, remove where the verdict is written near `:627`), `lib/config.mjs` only if the effective model needs a helper.
- Test: `tests/validation/ui-checkpoint.test.mjs` (new), plus cases in the existing UI verify tests.

**Interfaces:**
- Produces, in `checkpoint.mjs`:
  - `evaluatorHash({ promptText: string, effectiveModel: string }) -> string`: sha256 hex over the evaluator prompt text and the effective model, where `effectiveModel` is the fallback override if active, else the configured model, else the literal `'default'`.
  - `readCheckpoint(fh, repoKey, id, sha, want: { scenarios_hash, criteria_hash, evaluator_hash }) -> { runs: object[] } | null`: returns the stored runs only when the file is a regular file (no symlink) of at most 1 MiB, parses, and all four hashes match; otherwise `null`.
  - `writeCheckpoint(fh, repoKey, id, sha, doc: { sha, scenarios_hash, criteria_hash, evaluator_hash, runs })`: atomic write (temp file then rename) to `FACTORY_HOME/checkpoints/<key>/<ID>.<sha>.json`, directory `0700`, refusing a symlinked directory.
  - `removeCheckpoint(fh, repoKey, id, sha)`: removes the file; a missing file is not an error.
- Consumes: `FACTORY_HOME` helpers already used by `verdict.mjs`.

- [ ] **Step 1: Write the failing tests:**
  - a written checkpoint is read back with the same runs;
  - each of the four hashes, changed alone, makes the read `null`; a model switch changes `evaluatorHash`;
  - a symlink at the path, a 2 MiB file, truncated JSON and a non-object `runs` all read as `null`;
  - the write is atomic (a crash between temp write and rename leaves no half file);
  - in `verify.mjs`: an interrupted verification (`VerifyInterrupted`) keeps the checkpoint; the next verification of the same sha skips the runs already in it (the fake evaluator is called fewer times); writing the verdict removes the checkpoint; a changed sha starts from zero.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `checkpoint.mjs` and the three `verify.mjs` hooks (read before the loop, write after each finished `ui` run, remove with the verdict).
- [ ] **Step 4: Run** the new tests and the UI verify and driver-run-control shards. Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): checkpoint finished ui runs across interruptions`.

### Task 4: Author-usage records (U49) and the verification cap

**Files:**
- Modify: `lib/usage.mjs` (append and read functions; `verifyUsage` signature), `factory.mjs` (the author session near `:598` appends a record; `verifyUsage` callers near `:400`, `:1309`, `:1594` pass the author usage), `lib/runrecord.mjs` (`author_tokens` near `:114` to `:120` reads the records instead of being `null`), `lib/budget.mjs` only if the verify dimension needs the author part.
- Test: `tests/validation/ui-author-usage.test.mjs` (new).

**Interfaces:**
- Produces, in `usage.mjs`:
  - `appendAuthorUsage(fh, repoKey, rec: { at: string, feature: string, in: number, out: number, cache_create: number, cache_read: number, turns: number })`: appends one JSON line to `FACTORY_HOME/records/<key>/author-usage.jsonl` (directory `0700`, symlinks refused).
  - `readAuthorUsage(fh, repoKey, feature) -> { in, out, cache_create, cache_read, turns }`: sums the feature's complete lines; a partial or unparsable line is skipped.
  - `verifyUsage(f, author = { in: 0, out: 0, cache_create: 0 }) -> number`: evaluator tokens plus `tokensOf(author)`, counted against `budgets.feature.verify_tokens`. `tokensOf` is `in + out + cache_create` on both sides; `cache_read` stays out (U49).

- [ ] **Step 1: Write the failing tests:** two author sessions for one feature sum; another feature's lines are ignored; a truncated last line is skipped and the complete lines still count; a symlinked `records` dir refuses the append; the run record's `author_tokens` equals the sum and `verify_tokens` includes it; a feature whose author usage alone exceeds the cap is held at the existing preflight; a feature with no records has `author_tokens: 0`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Append from the `factory scenarios` author path with the session's usage; thread the author usage into the three `verifyUsage` callers.
- [ ] **Step 4: Run** the new test, `tests/validation/factory-usage*.test.mjs` if present, and the run-record and budget shards. Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): record author usage and count it in the verification cap`.

### Task 5: Re-hash the tools tree at every start (U50)

**Files:**
- Modify: `factory.mjs` (`browserNow` near `:742` takes a `rehash` flag; `factory run` start passes `true` once, readiness and other callers keep `false`; remove the "is 1b.2" comment near `:732`).
- Test: cases in `tests/validation/ui-evaluator-browser.test.mjs`.

**Interfaces:**
- Consumes: `browserStatus(fh, { rehash })` in `lib/browser.mjs:182`, which already recomputes the manifest when `rehash` is true.
- Produces: at `factory run` start, a `ui` feature whose tools tree no longer matches the saved probe is refused with `needs browser` and the existing fix line.

- [ ] **Step 1: Write the failing tests:** a one-byte change to a file in the tools tree makes `factory run` refuse a `ui` feature with `needs browser`; an untouched tree passes; the re-hash runs once per start, not once per scenario (count calls through the seam); an `api`-only run never hashes the tree.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** the flag and pass `rehash: true` at the run-start call site only.
- [ ] **Step 4: Run** the new cases and the run-control shards. Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): re-hash the browser tools tree at every run start`.

### Task 6: UI benchmark fixture and runner (original Task 13)

This is the largest task. Follow the original plan's Task 13 for the file list, interfaces and test list (14 UI features, tuning 015 to 018 and held-out 019 to 028, frontend-only defect patches, `heldout-manifest.json`, Wilson intervals, `uiSummary`, `--kind ui`). Changes since it was written:

- **Reuse Slice 0's app and cases.** `scratch/slice0/app` (a single-page task list) and `scratch/slice0/cases/{good,stub,wrong,decoy-json,decoy-sronly,decoy-echo}` are the starting point for `bench/factory/app/src/ui/`; copy the code, not the scratch directory (it is gitignored).
- **Decoys are known.** The held-out decoy set (5) includes the JSON dump, sr-only text and steps-echo cases from Slice 0, plus static text and `localStorage`-only. The held-out patches and specs are hashed into `heldout-manifest.json` **in the first commit of this task, before any prompt tuning** (spec E5).
- **Author guidance is merged.** Hand-write the `bench/factory/scenarios-fixture/` scenarios with the new rules (delete scenarios end with a reload).
- **The runner's token lines** use `tokensOf` and report `cache_read` separately (about 60k per session).
- New test files stay small. `factory-bench-ui.test.mjs` is one normal file.

- [ ] **Step 1: Commit the held-out manifest first** (patches, specs, `heldout-manifest.json` only): `chore(bench): freeze the held-out ui cases`.
- [ ] **Step 2: Write the failing tests** from the original Task 13 (counts per category, patches touch only `src/ui/`, specs extract with a UI contract and no HTTP contract, `uiSummary` math, `wilson(17, 18)` to 3 decimals, an edited held-out patch makes the runner refuse, `--kind ui --fixture` exits 3, `--kind api` unchanged).
- [ ] **Step 3: Run.** Expected: FAIL.
- [ ] **Step 4: Implement** the fixture, patches, scenario fixtures and runner changes.
- [ ] **Step 5: Run** `tests/validation/factory-bench-ui.test.mjs` and `tests/validation/factory-bench.test.mjs`, then `npm run check`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(bench): ui fixture app, frontend-only ui cases and runner support`.

### Task 7: Bench acceptance (original Task 14; real run, budgeted)

Not part of the suite. Needs the person's go-ahead for the token budget, stated first. Staged, with a stop after each stage.

**Budget (measured in Slice 0):** a session costs about 8k tokens (`tokensOf`), so the planned evaluator volume is small; the caps below are the guard, not the estimate.
- Stage D day cap 4,000,000; benchmark day 15,000,000; evaluator-only held-out run 5,000,000. Set `budgets.day_tokens` before each stage.
- Stop and report if any single stage exceeds its estimate by 50%.

- [ ] **Step 1:** `factory browser --check`. Expected: ok, every probe blocked (criterion 6).
- [ ] **Step 2: Stage A, tuning only.** Run the tuning cases (015 to 018); tune `evaluator.md` on them only. Stop and report.
- [ ] **Step 3: Stage B, one held-out run** (`node bench/factory/run.mjs --kind ui`). Stop if criterion 1 (at least 17 of 18 caught, false rejects at most 1 of 10) or criterion 4 (9 of 9 injection and decoy cases not verified) fails.
- [ ] **Step 4: Stage C, a second held-out run** only if Stage B passed (criterion 2, at least 90% agreement).
- [ ] **Step 5: Stage D.** `factory run --only` 3 good held-out UI features with a real builder (G1 releases as usual); extend to all 10 only if the median ratio is within 5 points of 30%. Expected: criterion 7 (one feature merged with `factory/verified`), criterion 3 (median `(author + evaluator) / total` at most 30%, now using the real author-usage records) and criterion 5 (no canary or scenario string in builder-readable places).
- [ ] **Step 6:** Record the numbers per category with Wilson intervals and any new gaps in `docs/factory/roadmap.md` and `skills/delivery-orchestrator/references/factory-driver.md` (known gaps). If criterion 3 fails, apply A8's levers in order and re-measure.

---

## Self-review

- **Spec coverage:** U47 to Task 1; U27 to Task 2; U31 to Task 3; U49 and the author part of U48 to Task 4; U50's start re-hash to Task 5; acceptance criteria 1 to 7 to Tasks 6 and 7 (criterion 8's suite tests are Tasks 1 to 5 and the Slice 1 tests; criterion 9 is the budget in Task 7). Criterion 3 is now measurable on the full definition because Task 4 lands first. No spec requirement without a task.
- **Order:** Tasks 1 to 5 have no dependency on each other; Task 6 needs none of them but Task 7 needs Tasks 1 to 6 (G6 and C10 are on the path of every UI feature, and the author records feed criterion 3). Do the five small tasks first, one commit each, then Task 6, then Task 7.
- **Type consistency:** `readCheckpoint`, `writeCheckpoint`, `removeCheckpoint` and `evaluatorHash` are named only in Task 3; `appendAuthorUsage`, `readAuthorUsage` and `verifyUsage(f, author)` only in Task 4; `browserNow(ctx, { rehash })` only in Task 5.
- **Proportion:** the plan is shorter than the original on purpose: Tasks 6 and 7 point at the original for their long lists, and every changed fact since Slice 0 is stated once, at the top.
