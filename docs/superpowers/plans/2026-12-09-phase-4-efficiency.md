# Phase 4 Efficiency (Cost per Feature) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Measure where a feature's tokens go per stage, then cut the median tokens per merged feature by at least 25% without weakening any gate.

**Architecture:** Measure first: run records gain the builder brief kind, the model and the evaluator scenario per session, and `skill-insights` joins records to transcripts by session id to attribute tokens per stage. A model-free cost tool (`bench/factory/cost.mjs`) turns that into baseline, comparison and route tables. The savings then land as small driver changes, each behind a test: a per-base-commit repo map handed to the builder only (copied into the builder clone like `fix-brief.md`), quick-tier test selection from that map, a convergence stop in the decision table, a per-scenario evaluator turn cap, and a preflight estimate in `deliver init --dry-run` read from `FACTORY_HOME/records`.

**Tech Stack:** Node >=22 ESM (`.mjs`), `node:test`, zero runtime dependencies, `git` through injected runners (`gitSafeOpts`, `ctx.git`), the `factory-world.mjs` test harness, `node scripts/run-tests.mjs quick|full`.

**Spec:** `docs/factory/specs/phase-4-efficiency.md` (revision 2). Parent: `docs/factory/roadmap.md` (Phase 4 outline).

**Base branch:** `origin/main` at `96c5c63` (Phase 1d merged: `profileFromBase`/`withProfile` in `factory.mjs:1161-1194`, `adoptcheck.mjs`).

## Global Constraints

- Exit: median tokens per merged feature down at least 25% against the pre-change baseline, verified-pass rate within 5 points, on at least 10 features; fixture and OffenFlow features reported separately, never pooled; size-normalised by criteria count.
- Attribution: at least 90% of transcript tokens attributed per stage on at least 10 recorded features. Without it no saving claim counts.
- Tokens are `in + out + cache_create` (`tokensOf`, `usage.mjs:17`); `cache_read` is reported beside, never summed in. Same definition as the budgets.
- No gate is weakened: `checks.required`, CI before verification (`driver.mjs:237`), hidden scenarios, anti-gaming G1-G7, holds and budgets keep their behaviour. **No scenario of the feature under verification is ever skipped.**
- Caches are keyed by base commit and config hash, live outside the repo (under `FACTORY_HOME`), are rebuilt when missing, corrupt or symlinked, and are safe to delete.
- Repo-derived text is untrusted: read only from `refs/remotes/origin/<base>` (never the builder worktree), reduced to safe paths and identifiers, size-capped, and handed to the builder only, never to the scenario author or the evaluator.
- No new config key. Routing uses `verification.model.{builder,author,evaluator}` (`config.mjs:53`, parsed at `:396`); an unknown key is rejected (`config.mjs:207`), so any key a later measurement needs goes into `configschema.mjs` first, in its own plan.
- Selection of changes uses the dev bench (tuning sets); the sealed held-out sets run only at the phase exit.
- The preflight estimate reads the driver's records (`FACTORY_HOME/records/<repo-key>.jsonl`, `runrecord.mjs:60`), never `<project>/.skill-runs`.
- Records and `si` output stay metadata only: ids, counts, fixed words; no prompt, path, command text or scenario text.
- Model-backed runs (baseline, candidate runs, route comparisons, sealed bench, OffenFlow) need the user's go-ahead: stop and ask.
- Zero runtime dependencies; `spawnSync` argv arrays, never shell strings. Tests: `node scripts/run-tests.mjs quick` while working, `node scripts/run-tests.mjs full` before the last commit.

## Review Focus

Failure modes the spec implies but no task's main tests exercise, most likely first, each pinned by a test in the named task:

1. **Poisoned or stale repo-map cache**: a cache file that is a symlink, truncated JSON, for another base sha, or edited by hand, and a builder-edited `.implementation/<ID>/repo-map.json` copy. Expected: the driver ignores the worktree copy, rebuilds the cache from `origin/<base>`, and the next brief's map equals a fresh build. (Task 4)
2. **Transcript gaps and duplicates**: a recorded session with no transcript, a resumed session whose history repeats its parent, a subagent folder with no parent in the records, one session id in two records (a feature retried in a later run). Expected: coverage goes down (never above 100%), no token counted twice, the row says which ids were missing. (Task 2)
3. **Hostile names in the tree**: file names with newlines, bidi or control characters, instruction-shaped names, symlinks, gitlinks, binary or 5 MB sources, 20000 files. Expected: such entries are omitted and counted, the map stays under its byte cap, and nothing outside the safe path and identifier alphabets reaches the builder. (Task 4)
4. **Failure signatures without progress in between**: the same CI failure seen again after a person's `retry` with no fix round, a CI failure followed by a verify failure, `max_fix_rounds` 0 and 1. Expected: convergence fires only when a fix round separates two equal signatures, and an exhausted round cap still blocks as today. (Task 6)
5. **Sparse or foreign records at preflight**: no records file, an empty or symlinked one, records from before Phase 4 (no `criteria_count`), absurd token counts, a 20 MB file. Expected: `deliver init --dry-run` prints "no estimate" or a labelled fallback, exits 0, and never blocks init. (Task 8)

---

## Rulings

Decisions the spec leaves to the plan or that the code forces. Each is reflected in the tasks.

1. **Order is measure-first.** Tasks 1-3 change no behaviour; the baseline (Task 3 STOP) is recorded from the Task 3 commit, before any saving is enabled. Tasks 4-9 may be built meanwhile on the branch; the baseline file records the `delivery-orchestrator` skill stamp (`skillStamps`, `runrecord.mjs:30`) and `cost.mjs compare` refuses a candidate with the same stamp.
2. **Brief kinds.** The spec names `build`, `fix`, `continue`; the driver has five briefs (`BRIEFS`, `driver.mjs:8`) plus a `continue` flag (`act.continue`, `factory.mjs:1110`). Records keep the exact `brief` and `continue`; `si` groups them: `continue` when `continue` is true, else `build` for `build`, else `fix` (`local_fix`, `antigaming_fix`, `ci_fix`, `symptom_fix`).
3. **Join by session id, not only by time window.** Records already carry each session id (`runrecord.mjs:97-100`); builder transcripts land in `~/.claude/projects/<mangled builder clone>/<id>.jsonl` and subagents in `<id>/subagents/`. `si` finds transcripts by id across the projects dir; the old window join stays for the existing table.
4. **Stages from transcripts.** Builder sessions: `orient` (main-thread turns before the first write tool), `check` (turns whose Bash command classifies as test, lint, typecheck or build), `build` (the rest); subagents take the stage of the implementer role file they read (`skills/implementer/core/roles/<role>.md`: `qa` is `test`, `reviewer`/`security`/`database` are `review`, `architect`/`software-engineer` are `build`), else the parent's heuristics. A `fix` or `continue` session is stage `fix` overall, with the same sub-split reported. Author is `author`, evaluator is `evaluator`. Attributed = tokens of transcripts linked to a recorded session; the denominator adds unlinked transcript tokens inside the feature window in the same folders and recorded tokens whose transcript is missing.
5. **Repo map reaches the builder as a copy.** The builder sandbox denies reads of `FACTORY_HOME` (`sandbox.mjs:160-162`), so the cache stays in `FACTORY_HOME/cache/repo-map/<repo-key>/` and the driver writes a copy to `.implementation/<ID>/repo-map.json` in the builder clone before the session (the `fix-brief.md` pattern, `factory.mjs:1236`). The driver never reads the copy back.
6. **Repo map content is paths, identifiers and integers only.** No file text, comments or import specifier strings. "Owners of rules from the profile" becomes `rules: {section, file, line}[]` taken from the cites of the lint-clean profile that `profileFromBase` returns.
7. **Check tiers in factory mode.** Factory runs refuse `local_checks` (`factory.mjs:810`), so the driver runs no checks itself: the quick tier is the builder's own test runs (guided by the map's `testsFor`), the full tier is CI (`checks.required`), and verification already runs only at `ci_passed` (`driver.mjs:237`). Affected-test selection is therefore advisory and cannot weaken a gate; its miss rate is measured model-free on seeded cases.
8. **Convergence stop.** A failure signature is a hash of driver-owned data only: sorted failing CI check names (`f.ci_failing`, `factory.mjs:1374`) or sorted `<scenario id>:<family or status>` of a failed verdict. When the last two signatures are equal and a fix round separates them, and rounds are still left, the feature is held (`no_progress`) instead of getting another round. An exhausted round cap still blocks (`fixOrBlock`, `driver.mjs:113-118`). Equality is exact: a fix that clears one of two failing checks is progress.
9. **`awaiting_human` from `ci_failed` and `verify_failed`.** Neither state has that edge today (`queue.mjs:13-14`). Both gain it, allowed only for `--kind no_progress` (`deliver hold`) and `canHold(state, kind)`; every other hold from those states keeps today's attention-and-stop path. Release is `deliver retry` (back to `pr_open`), which clears the signatures.
10. **Regression-set skipping is deferred.** No code runs earlier features' scenarios today (`verifyFeature` runs only the feature's own stored set, `verify.mjs:381`), so design item 6's import-closure skip has nothing to apply to. This plan ships the per-scenario turn cap and a test that every own scenario always runs. `buildRepoMap` takes any sha, so a later regression-set plan can compute the closure on base and head as the spec requires.
11. **Per-scenario step cap** reuses the session turn limit: `min(verification.max_turns.evaluator, 20 + 4 x (setup + steps) + 2 x expect)` (base 12 superseded by Task 7 fix round 1). A session that hits it is an `EvaluatorFault('max_turns')` (retried once, then a hold), never a pass, so a cap set too low costs holds, not catches.
12. **Fix-loop escalation ("one tier up after two failed rounds") is deferred.** There is no model ladder in the config, and the convergence stop already ends a loop that repeats itself. If the route comparison (Task 9) shows a cheap builder route fails rounds a strong one passes, a key is added to `configschema.mjs` in a separate plan.
13. **Dev bench versus "after each change".** Exit 3 and the anti-goal say "after each change"; the open point says the sealed set runs only at exit. Each change is checked on the dev (tuning) bench; the sealed held-out bench runs once at exit.
14. **Cost metric.** "Merged feature" means a record with `verdict: 'pass'` (in `pr-only` mode a verified feature waits for a person). Primary metric: median tokens per such feature over the same feature list on both sides; tokens per criterion is printed too and is the metric when the lists differ.
15. **Spec line references that drifted** (the plan uses the current lines): `limits.max_fix_rounds` default `config.mjs:48` (spec `:47`), `verification` default `:53` (spec `:52`), unknown-key rejection `:18` and `:207` (spec `:62`), `verification.model` parse `:396` (spec `:236`), round cap `driver.mjs:108-118` (spec `:105`). `runrecord.mjs:60` and `:93` match.

---

### Task 1: Run-record fields for attribution

**Files:**
- Modify: `skills/delivery-orchestrator/core/scripts/lib/sessions.mjs:492-496` (keep `init.model`)
- Modify: `skills/delivery-orchestrator/core/scripts/factory.mjs:364-367` (`usageEntry`), `:1255` (builder entry), `:636` (author-usage line)
- Modify: `skills/delivery-orchestrator/core/scripts/lib/evaluator.mjs:394-397, :515` (evaluator entry)
- Modify: `skills/delivery-orchestrator/core/scripts/lib/runrecord.mjs:93-100` (`session`), `:155-165` (`buildRecord`)
- Modify: `skills/delivery-orchestrator/core/scripts/lib/usage.mjs:90-101` (author record `id`)
- Modify: `skills/delivery-orchestrator/core/scripts/deliver.mjs:374-384` (`C.init`: `criteria_count` on each feature from `buildQueue`)
- Test: `tests/validation/factory-runrecord.test.mjs` (new tests), `tests/validation/ui-author-usage.test.mjs`

**Interfaces:**
- Produces: a record session is `{role, id, in, out, cache_create, cache_read, turns, brief?, continue?, model?, scenario?}` where `brief` is one of `BRIEFS` (builder only), `continue` is a boolean (builder only), `model` matches `MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}(?:\[[0-9a-z]{1,8}\])?$/`, `scenario` matches `SCEN_ID` (`scenarios.mjs:14`, evaluator only). A field that fails validation is dropped, the session is kept.
- Produces: `buildRecord(...).criteria_count: number|null` (integer 0-1000 from `f.criteria_count`).
- Produces: author-usage lines may carry `id` (`SESSION_ID`); `readAuthorUsage` ignores it; new `readAuthorSessions(fh, repoKey, feature): {id: string, tokens: number}[]` in `usage.mjs` for `si`.
- Produces: `runSession(...)` result `init.model: string|null`.

- [ ] **Step 1: Failing tests.**
  - `buildRecord` of a feature whose sessions carry `brief: 'symptom_fix', continue: true, model: 'claude-sonnet-5[1m]'` keeps all three; `brief: 'rm -rf'`, `model: '../x'`, `continue: 'yes'`, `scenario: 'S-1; x'` are each dropped while `role`, `id` and counts stay.
  - A builder entry from a fake `runSession` returning `init: { model: 'm1' }` for act `{do:'build', brief:'ci_fix', continue:true}` (through `factory-world.mjs`, `builderRuns`) lands in `f.sessions` with `brief: 'ci_fix', continue: true, model: 'm1'`.
  - An evaluator entry carries the scenario id it ran.
  - `deliver init` over two specs with 3 and 5 AC/EC/ER rows stores `criteria_count` 3 and 5 on the queue features; a merged record carries it; a record from a pre-Phase-4 queue feature has `criteria_count: null`.
  - `appendAuthorUsage` with `id: 'sess-1'` round-trips through `readAuthorSessions`; `readAuthorUsage` sums are unchanged.
  - Metadata only: `JSON.stringify(record)` contains no prompt text, path or command (extend the existing "metadata only" assertion).
- [ ] **Step 2:** Run `node --test tests/validation/factory-runrecord.test.mjs tests/validation/ui-author-usage.test.mjs`. Expected: FAIL on the new tests.
- [ ] **Step 3:** Implement. `usageEntry(role, r, extra = {})` in both `factory.mjs` and `evaluator.mjs` spreads `extra` (`{brief, continue}` from `act`, `{scenario: sc.id}`) and `model: r?.init?.model ?? null`. Validation lives only in `runrecord.mjs` `session()` (import `BRIEFS` from `driver.mjs`, `SCEN_ID` from `scenarios.mjs`). `C.init` counts `extractCriteria(text).ac.length + ec.length + er.length` from each queued spec file; an unparsable spec gives `null`.
- [ ] **Step 4:** Re-run the two files, then `node scripts/run-tests.mjs quick`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): record brief kind, model and scenario per session`.

---

### Task 2: Per-stage attribution in `si runs-factory`

**Files:**
- Modify: `skills/skill-insights/core/scripts/lib/transcripts.mjs:26-37` (Bash command class, usage model)
- Create: `skills/skill-insights/core/scripts/lib/stages.mjs`
- Modify: `skills/skill-insights/core/scripts/lib/factory.mjs` (session-id join, attribution, percentiles)
- Modify: `skills/skill-insights/core/scripts/si.mjs:142-188` (`runsFactory`: stage tables, `--json`)
- Modify: `skills/skill-insights/references/metrics.md`, `skills/skill-insights/SKILL.md` (one paragraph each)
- Test: `tests/validation/skill-insights-stages.test.mjs`

**Interfaces:**
- Consumes: record sessions from Task 1; `readAuthorSessions` (Task 1) through `FACTORY_HOME/records/<key>/author-usage.jsonl` in `--repo` mode.
- Produces in `transcripts.mjs`: tool entries for `Bash` gain `check: 'test'|'lint'|'typecheck'|'build'|null` (classified in memory from `input.command`; the command text is never kept); usage entries gain `model: string|null` from `message.model` (same `MODEL` pattern as Task 1).
- Produces in `stages.mjs`:
  - `STAGES = ['orient','build','check','test','review','fix','author','evaluator']`
  - `classifyCommand(cmd: string): 'test'|'lint'|'typecheck'|'build'|null` — test: `npm|pnpm|yarn|bun (run )?test`, `node --test`, `jest|vitest|mocha|pytest|go test|cargo test`, `run-tests`; typecheck: `\btsc\b|typecheck`; lint: `\beslint\b|\blint\b`; build: `(npm|pnpm|yarn) run build`. First match in that order.
  - `subagentRole(entries): string|null` — the first `read.file` matching `/\/implementer\/core\/roles\/([a-z-]+)\.md$/`.
  - `sessionStages(entries, {role, group, subagentRole}): Record<Stage, number>` — tokens per stage per Ruling 4.
- Produces in `factory.mjs`:
  - `briefGroup(s): 'build'|'fix'|'continue'|null` (Ruling 2).
  - `attributeFeatures(records, byId: Map<string,{entries, subagents: {entries}[]}>, windowTurns): Row[]` with `Row = {run, feature, criteria_count, verdict, outcome, tokens: number, cache_read: number, stages: Record<Stage,number>, by_role_group: Record<string, number[]>, linked_tokens, unlinked_tokens, missing_ids: number, coverage: number|null}`.
  - `percentile(xs: number[], p: number): number|null` (nearest rank).
  - `stageSummary(rows): {role_group: {key, n, median, p90}[], stage: {stage, n, median, p90}[], coverage: {features: number, at_least_90: number, overall: number|null, rule_met: boolean}}` where `rule_met` is at least 10 features and overall at least 0.9.
- CLI: `si runs-factory [--dir D | --repo O/N] [--json] [--out F]` prints the existing table, then "tokens by role and brief kind (median, p90)", "tokens by stage", and `attribution: <x>% of <n> tokens over <m> features; rule (>=90% on >=10 features): met|not met`. `--json` prints `{rows, summary}`.

- [ ] **Step 1: Failing tests** (transcripts written into `tmpDir`, records with the Task 1 fields):
  - A builder transcript with two Read turns, an Edit, a `npm test` Bash turn and a final Edit gives `orient` = first two turns, `check` = the Bash turn, `build` = the rest; a `ci_fix` session gives stage `fix` with the same sub-split; a subagent that reads `.../implementer/core/roles/reviewer.md` is `review`, one reading `qa.md` is `test`.
  - Session-id join: a record listing ids `a` and `b` with transcripts in two different project folders attributes both; a third transcript in the `a` folder inside the window and not in any record counts as unlinked.
  - `classifyCommand` table: `node --test x`, `npx vitest`, `npm run lint`, `npx tsc --noEmit`, `git status` (null).
  - `percentile([1..10], 0.9) === 9`; `percentile([], 0.5) === null`.
  - `rule_met` is false for 9 features at 95% and true for 10 at 90%.
  - **Review Focus 2:** a recorded id with no transcript raises `missing_ids` and lowers `coverage`; a forked session repeating its parent counts each turn once (`dedupeSessions`); a subagent folder whose parent id is in no record is unlinked; the same id in two records is counted once, in the later record, and both rows say so; coverage is never above 1.
  - Redaction: CLI output and `--json` contain no folder name, path, command text or message text (reuse the F5 leak check).
- [ ] **Step 2:** Run `node --test tests/validation/skill-insights-stages.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement. In `si.mjs`, find transcripts by id with one directory listing per project folder (`<id>.jsonl`, and `<id>/subagents/*.jsonl`), parse with `parseSession`, dedupe with `dedupeSessions`.
- [ ] **Step 4:** Re-run, then `node --test tests/validation/skill-insights.test.mjs` (existing F1-F11 unchanged). Expected: PASS.
- [ ] **Step 5: Commit** `feat(skill-insights): per-stage token attribution for factory runs`.

---

### Task 3: Cost tool and baseline (STOP: model spend)

**Files:**
- Create: `bench/factory/cost.mjs`, `bench/factory/cost-set.json`
- Modify: `bench/factory/README.md` (section "Cost runs (Phase 4)")
- Test: `tests/validation/factory-cost.test.mjs`

**Interfaces:**
- Consumes: `si runs-factory --repo <o/n> --json` output (Task 2).
- Produces CLI `node bench/factory/cost.mjs <summary|compare> ...`:
  - `summary --in si.json [--set cost-set.json]`: per feature tokens, tokens per criterion, verdict; median and p90; coverage line; refuses input whose rows carry more than one `project` hash ("fixture and OffenFlow are never pooled").
  - `compare --baseline A.json --candidate B.json [--set cost-set.json]`: `{n_base, n_cand, paired, median_base, median_cand, reduction, per_criterion: {base, cand, reduction}, pass_rate_base, pass_rate_cand, delta_points, checks: {n_at_least_10, reduction_at_least_25, pass_within_5, attribution_rule_met, stamps_differ}}`; exit 0 only when every check holds, 3 when it ran but a check failed, 2 on a refusal (mixed projects, equal `delivery-orchestrator` stamps, fewer than 10 rows).
- `cost-set.json`: `{"note": ..., "fixture": ["FEATURE-001","FEATURE-002","FEATURE-003","FEATURE-004","FEATURE-015","FEATURE-016","FEATURE-017","FEATURE-018"], "needs_decision": "two more dev features or repeats to reach 10; see the plan's decisions list"}`.

- [ ] **Step 1: Failing tests** with synthetic `si --json` files: 12 baseline rows at 1.0M tokens and 12 candidate rows at 0.7M with equal pass rates pass every check (`reduction 0.3`); 0.8M fails `reduction_at_least_25`; a candidate pass rate 6 points lower fails `pass_within_5`; mixed `project` hashes refuse (exit 2); identical stamps refuse; 9 rows refuse; tokens per criterion uses `criteria_count` and skips `null` rows with a count of skipped rows.
- [ ] **Step 2:** Run `node --test tests/validation/factory-cost.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement `cost.mjs` (own `parseArgs`, `USAGE`, `die(msg, code)` as in `run.mjs`). Write the README section: how to record a baseline, where the file goes (`docs/factory/spikes/cost-baseline-<date>.json`), and that the dev features are used for selection.
- [ ] **Step 4:** Re-run, then `node scripts/run-tests.mjs quick`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(bench): cost summary and comparison for factory runs`.
- [ ] **Step 6: STOP and ask the user** (model spend). Needed: a go-ahead for at least 10 factory runs on the fixture cost set from this commit (the bench app as a GitHub repository, per `bench/factory/README.md` "Authoring the scenarios" step 1), the decision on the 10th feature (Decisions list), and whether OffenFlow features join (reported separately). After the runs: `si runs-factory --repo <o/n> --json > docs/factory/spikes/cost-baseline-<date>.json`, `cost.mjs summary` into `docs/factory/spikes/cost-baseline-<date>.md`, commit `docs(factory): phase 4 cost baseline`. Until then Tasks 4-9 proceed; nothing is claimed.

---

### Task 4: Repo map cache, builder-only handoff

**Files:**
- Create: `skills/delivery-orchestrator/core/scripts/lib/repomap.mjs`
- Modify: `skills/delivery-orchestrator/core/scripts/factory.mjs:1113-1114` (`baseBrief`), `:1216-1236` (`builderSession`: hand the map before `briefFor`)
- Modify: `skills/delivery-orchestrator/core/scripts/probe.mjs:47-48` (`'write cache/'` probe), `lib/hardstops.mjs:48-49` (row text)
- Modify: `skills/delivery-orchestrator/references/factory-driver.md` (repo map paragraph)
- Create fixtures: `tests/fixtures/repomap/app/` (`src/lib/format.mjs`, `src/index.mjs` re-exporting it, `src/pages/list.mjs`, `src/dyn.mjs` with `import(name)`, `tests/format.test.mjs`, `tests/list.test.mjs`, `styles/tokens.css`)
- Test: `tests/validation/repomap.test.mjs`, `tests/validation/repomap-handoff.test.mjs`

**Interfaces:**
- Consumes: `isTestFile(p, globs)` (`antigaming.mjs:56`), `globToRegex` (`config.mjs`), `profileFromBase(ctx)` (`factory.mjs:1161`), `privateDir` (`factory.mjs:131`), `writeJsonAtomic` (`factoryhome.mjs:12`).
- Produces in `repomap.mjs`:
  - `REPO_MAP_VERSION = 1`; `MAP_MAX_BYTES = 1048576`; `MAX_PARSED = 2000`; `SOURCE_MAX_BYTES = 262144`.
  - `SAFE_PATH = /^[A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+-]+)*$/` (at most 200 chars, no `.`/`..` segment); `IDENT = /^[A-Za-z_$][\w$]{0,63}$/`.
  - `parseModule(text: string): {imports: string[] /*relative specifiers only*/, exports: string[], dynamic: boolean}` — line-based; `dynamic` for `import(`/`require(` with a non-literal argument.
  - `resolveSpecifier(from: string, spec: string, files: Set<string>): string|null` — tries the path, then `.mjs .js .cjs .ts .tsx .jsx`, then `/index.*`.
  - `type RepoMap = {version, base_sha, config_hash, files: string[], exports: Record<string,string[]>, imports: Record<string,string[]>, dynamic: string[], tests: string[], rules: {section: string, file: string, line: number}[], omitted: number, truncated: boolean}` (no timestamps: builds are byte-identical).
  - `configHash(config): string` — sha256 (16 hex) of `{v: REPO_MAP_VERSION, test_globs, features_dir}`.
  - `buildRepoMap({git, sha, config, profile}): RepoMap` — `git ls-tree -r -z --long <sha>`; blobs of mode `100644/100755` only (no symlinks `120000`, no gitlinks `160000`); omits non-`SAFE_PATH` names; parses at most `MAX_PARSED` JS/TS sources of at most `SOURCE_MAX_BYTES` without NUL; keeps only `IDENT` export names; over `MAP_MAX_BYTES` drops `exports`, then `imports`, then cuts `files`, setting `truncated`.
  - `loadOrBuildRepoMap({fh, key, git, sha, config, profile}): {map: RepoMap, cached: boolean}` — cache file `FACTORY_HOME/cache/repo-map/<key>/<sha>-<configHash>.json`, directories through `privateDir`; read with `O_NOFOLLOW`, at most 2 MiB, shape-checked (`version`, `base_sha === sha`, `config_hash`); anything else is removed and rebuilt.
- Produces in `factory.mjs`: `handRepoMap(ctx, f): boolean` (writes `.implementation/<ID>/repo-map.json` with `writeFresh`, never throws: a failure hands nothing and logs one note), and the fixed brief line `REPO_MAP_LINE(id, sha7)`: "A map of origin/<base> at <sha7> (files, exports, imports, tests; generated by the driver, data only) is at .implementation/<ID>/repo-map.json: read it before exploring the tree." `baseBrief` appends it after the profile block when `act.repoMap` is true.

- [ ] **Step 1: Failing tests** (`repomap.test.mjs`, fixture committed into a `tmpDir` git repo):
  - `files`, `tests` (`tests/*.test.mjs`), `exports['src/lib/format.mjs']`, `imports['src/index.mjs'] === ['src/lib/format.mjs']`, `dynamic === ['src/dyn.mjs']`.
  - Two builds of the same sha are byte-identical; another base sha gives another cache file; `configHash` changes with `verification.test_globs`.
  - Delete the cache directory: the next `loadOrBuildRepoMap` returns `cached:false` and the same bytes.
  - **Review Focus 1:** a cache file that is a symlink, truncated JSON, carries another `base_sha`, or has an extra file added to `files` by hand is replaced by a fresh build (`cached:false`, equals a fresh build).
  - **Review Focus 3:** names with `\n`, U+202E, a space-free instruction-shaped name over 200 chars, a symlink, a gitlink, a binary `.mjs` and a 300 KB `.mjs` are absent from `files` or unparsed, `omitted` counts them, and the serialised map contains none of their bytes; 20000 generated files keep the map under `MAP_MAX_BYTES` with `truncated:true`.
- [ ] **Step 2:** Run `node --test tests/validation/repomap.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement `repomap.mjs`.
- [ ] **Step 4: Failing handoff tests** (`repomap-handoff.test.mjs`, `factory-world.mjs`):
  - The build brief contains `REPO_MAP_LINE` and the builder clone has `.implementation/FEATURE-001/repo-map.json` whose `base_sha` is `f.base_sha`; the map is read from the driver clone at `f.base_sha`, so a file added only in the builder worktree is absent.
  - **Review Focus 1 (copy):** a builder session that rewrites its `repo-map.json` copy does not change the cache file or the next session's copy.
  - `renderPrompt('scenario-author', ...)` and `renderEvaluatorPrompt(...)` built in a world with a map contain neither the line nor any map path (sentinel file name).
  - A map that cannot be built (fake `git` failing `ls-tree`) gives a brief without the line and one note; the session still runs.
  - The probe list contains `'write cache/'` and `HOME_SUBDIRS['write cache/'] === 'cache'`.
- [ ] **Step 5:** Implement the handoff and probe row. Run both test files, then `node --test tests/validation/adopt-injection.test.mjs` (profile block unchanged). Expected: PASS.
- [ ] **Step 6: Commit** `feat(delivery-orchestrator): per-commit repo map for the builder`.

---

### Task 5: Quick tier and affected-test selection

**Files:**
- Modify: `skills/delivery-orchestrator/core/scripts/lib/repomap.mjs` (`testsFor`, `affectedTests`; `REPO_MAP_VERSION = 2`)
- Modify: `skills/delivery-orchestrator/core/scripts/factory.mjs` (`REPO_MAP_LINE` gains the quick-tier sentence)
- Create: `bench/factory/affected.mjs`, `bench/factory/affected-app/` (copy of the Task 4 fixture shape plus `src/pages/detail.mjs`, `tests/detail.test.mjs`), `bench/factory/cases-affected/cases.json` and patches `a01-format-via-barrel.patch`, `a02-css-token.patch`, `a03-new-file.patch`, `a04-delete-file.patch`, `a05-dynamic-import.patch`, `a06-test-only.patch`, `a07-rename.patch`, `a08-package-json.patch`
- Test: `tests/validation/repomap-affected.test.mjs`

**Interfaces:**
- Consumes: `RepoMap` (Task 4).
- Produces:
  - `RepoMap.testsFor: Record<string, string[]>` — for every parsed source, the sorted tests whose transitive import closure reaches it; tests that import a `dynamic` file appear under every source.
  - `affectedTests(map: RepoMap, changed: {path: string, status: 'A'|'M'|'D'|'R'}[]): {all: boolean, tests: string[], why: string|null}` — fail closed: `all:true` when `map.truncated`, or any change is `A`, `D` or `R`, or a changed path is not in `testsFor` and not a test file (CSS, JSON, env, config, lockfile, unparsed source). Changed test files are always in `tests`.
  - Brief sentence (fixed): "Quick checks while you work: for each file you change, run the tests the map lists for it under testsFor; when a changed or new file has no entry, run the full test command. CI runs the full suite and verification runs only after CI passes."
  - CLI `node bench/factory/affected.mjs [--cases cases-affected|cases] [--json]`: per case, commits the base, builds the map, applies the patch, runs every test file alone (`node --test <file>`) and records failing files, then checks failing files are a subset of `affectedTests(...).tests` unless `all`. Prints `misses: <n>`; exit 1 when misses > 0.

- [ ] **Step 1: Failing tests:** `affectedTests` cases: a change to `src/lib/format.mjs` selects `tests/format.test.mjs` and `tests/list.test.mjs` (through the `src/index.mjs` re-export); `styles/tokens.css`, `package.json`, an added file, a deleted file and a rename each give `all:true` with a `why`; a test-only change selects that test; a truncated map gives `all:true`. Then the harness over `cases-affected` and over the API cases (`bench/factory/cases` against `bench/factory/app`) reports `misses: 0`.
- [ ] **Step 2:** Run `node --test tests/validation/repomap-affected.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement `testsFor` (reverse closure over `imports`), `affectedTests`, the brief sentence and the harness.
- [ ] **Step 4:** Re-run; `node bench/factory/affected.mjs` and `node bench/factory/affected.mjs --cases cases`. Expected: PASS, `misses: 0` twice.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): affected-test selection from the repo map`.

---

### Task 6: Convergence stop

**Files:**
- Modify: `skills/delivery-orchestrator/core/scripts/lib/driver.mjs:58-62` (`canHold(state, kind)`), `:108-118` (`fixOrBlock`)
- Modify: `skills/delivery-orchestrator/core/scripts/lib/queue.mjs:13-14` (`ci_failed`, `verify_failed` gain `awaiting_human`)
- Modify: `skills/delivery-orchestrator/core/scripts/deliver.mjs:1022-1046` (`C.hold`: those two states only with `--kind no_progress`), `:985-1017` (`C.retry` clears `f.fail_sigs`)
- Modify: `skills/delivery-orchestrator/core/scripts/factory.mjs:1374` (`stepCi`), `:1416-1453` (`stepVerify`), `:1877` (`canHold(f.state, act.kind)`)
- Modify: `skills/delivery-orchestrator/references/states.md`, `references/verification.md` (convergence row)
- Test: `tests/validation/factory-convergence.test.mjs`; update `tests/validation/factory-driver.cases.mjs` only where a test asserts the exact `TRANSITIONS` table

**Interfaces:**
- Produces in `driver.mjs`:
  - `NO_PROGRESS = 'no_progress'`
  - `failSig(kind: 'ci'|'verify', items: string[]): string` — `${kind}:` plus sha256 (16 hex) of the sorted, de-duplicated items.
  - `ciItems(names: string[]): string[]`; `verifyItems(results: {id, status, flaky}[], families: Record<string,string>|null): string[]` (`<id>:<family|fail|blocked|flaky>` for non-passing results).
  - `converged(f): boolean` — `f.fail_sigs` (array of `{sig, round}`, at most 4 kept) has its last two entries with equal `sig` and `last.round > prev.round`; malformed entries make it false.
  - `fixOrBlock` order: unknown limit or counter holds (unchanged), no rounds left blocks (unchanged), `converged(f)` returns `hold(NO_PROGRESS, '<CI|verification> failed the same way after fix round <n>: <names or ids>; a person looks at it')`, else the fix action.
  - `canHold(state, kind)`: true for `ci_failed`/`verify_failed` only when `kind === NO_PROGRESS`; other states as today.
- Produces in `factory.mjs`: on a CI failure and on a verify `fail`, `update(...)` pushes `{sig, round: f.fix_rounds}` to `f.fail_sigs`.

- [ ] **Step 1: Failing tests** (pure `nextAction` plus one `factory-world.mjs` run):
  - CI fails with `['test']`, one fix round, fails with `['test']` again, `max_fix_rounds: 3`: the action is `hold` kind `no_progress`, the feature ends `awaiting_human`, the attention row names `test`, and only one builder fix session ran.
  - CI fails `['test','lint']`, then `['test']`: a second fix round runs.
  - Verify fails `S-1:content` twice with a round between: hold; `S-1:content` then `S-1:navigate`: a fix round.
  - Budget pin (exit 5 shape): fake builder sessions of 300k tokens each and `budgets.feature.tokens` 3M; at the hold the builder tokens are below 60% of the cap (two sessions, 600k).
  - **Review Focus 4:** the same CI signature after `deliver retry` with no fix round in between gives a fix round, not a hold; a CI signature followed by an equal-looking verify signature never matches (different `kind` prefix); `max_fix_rounds: 0` and `1` block exactly as today; `deliver hold --kind budget` from `ci_failed` is still refused; `retry` empties `fail_sigs`.
- [ ] **Step 2:** Run `node --test tests/validation/factory-convergence.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement. The hold reason uses check names already cleaned by `stepCi` and scenario ids and family words only; nothing from scenario text.
- [ ] **Step 4:** Re-run; then `node scripts/run-tests.mjs full` (the driver, run-control and ui-driver shards exercise every hold path). Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): stop a fix loop that repeats the same failure`.

---

### Task 7: Evaluator spend controls

**Files:**
- Modify: `skills/delivery-orchestrator/core/scripts/lib/evaluator.mjs` (export `uiTurnCap`)
- Modify: `skills/delivery-orchestrator/core/scripts/lib/verify.mjs:603-612` (`uiCall` passes the capped `maxTurns`)
- Modify: `skills/delivery-orchestrator/references/verification.md` (turn cap; the own-criteria rule; regression skip deferred)
- Test: `tests/validation/ui-turn-cap.test.mjs`

**Interfaces:**
- Produces: `uiTurnCap(sc: {setup?: string[], steps: string[], expect: string[]}, maxTurns: number): number` = `Math.min(maxTurns, 20 + 4 * (setup.length + steps.length) + 2 * expect.length)` (base 12 superseded by Task 7 fix round 1); never below 5 (the `verifyFeature` floor, `verify.mjs:392`).

- [ ] **Step 1: Failing tests:**
  - `uiTurnCap` for 0 setup, 1 step, 1 expect with `maxTurns` 60 is 18; for 20 setup, 20 steps, 10 expect it is 60.
  - Through `verifyFeature` with a fake `runUiScenario` seam that records `ctx.maxTurns`: each session gets the cap of its own scenario.
  - A fake session failing with `max_turns` twice gives an `EvaluatorFault` (hold), never a `pass`.
  - Own criteria always run: a feature with 3 api and 4 ui scenarios and a diff touching one file calls the runner for every scenario (api twice each, ui twice each on pass), whatever files the diff touches.
  - Unchanged: a ui run whose first session fails does not start its second (U22).
- [ ] **Step 2:** Run `node --test tests/validation/ui-turn-cap.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Re-run; then `node --test tests/validation/ui-scenarios-verify.test.mjs tests/validation/ui-evaluator-session.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): per-scenario evaluator turn cap`.

---

### Task 8: Preflight estimate in `deliver init --dry-run`

**Files:**
- Create: `skills/delivery-orchestrator/core/scripts/lib/estimate.mjs`
- Modify: `skills/delivery-orchestrator/core/scripts/deliver.mjs:408` (dry-run output), HELP at `:41`
- Modify: `skills/delivery-orchestrator/references/run-control.md` (estimate paragraph)
- Test: `tests/validation/factory-estimate.test.mjs`

**Interfaces:**
- Consumes: `latestPerFeature` (`runrecord.mjs:77`), `tokensOf` (`usage.mjs:17`), `criteria_count` (Task 1).
- Produces in `estimate.mjs`:
  - `readDriverRecords(file: string): {records: object[], problem: string|null}` — refuses a symlinked file or parent, a file over 16 MiB, a non-regular file (`problem` set, `records` empty); skips unparsable lines.
  - `sizeBucket(n: number|null): 'S'|'M'|'L'|null` — S at most 3 criteria, M 4-7, L 8 or more.
  - `featureTokens(rec): number|null` — `tokensOf` over non-author sessions plus `author_tokens`; null when a count exceeds 1e9.
  - `estimate(records, queue: {id: string, criteria_count: number|null}[], budgetTokens: number): {basis: string, merged_records: number, features: {id, bucket, n, median, p90, fallback: boolean}[], total_median: number|null, budget_tokens: number, over_budget: string[], note: string|null}` — uses records with `verdict: 'pass'` only; a bucket with fewer than 3 records falls back to all such records (`fallback:true`); fewer than 3 overall gives `median: null` and `note: 'no estimate: <n> verified record(s)'`; `over_budget` lists ids whose p90 exceeds the budget.
- CLI: the dry-run JSON gains `estimate` (from `factoryHome()/records/<repoKey(repo)>.jsonl`, never `<root>/.skill-runs`) and `budget_tokens` from the config; a warning line per `over_budget` id. Never dies.

- [ ] **Step 1: Failing tests:** 12 synthetic merged records (4 per bucket) give the right medians and p90s; a queue feature in a bucket with 2 records falls back; `over_budget` fires when p90 exceeds `budgets.feature.tokens`; a `.skill-runs/factory-runs.jsonl` with planted huge numbers is ignored (the estimate is unchanged).
  - **Review Focus 5:** no file, an empty file, a symlinked file, a 20 MB file, only pre-Phase-4 records (`criteria_count` absent) and a record with `in: 1e15` each give `exit 0` from `deliver init --dry-run` with a `note` or fallback and no stack trace.
- [ ] **Step 2:** Run `node --test tests/validation/factory-estimate.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Re-run; `node --test tests/validation/delivery-orchestrator.s1of3.test.mjs tests/validation/delivery-orchestrator.s2of3.test.mjs tests/validation/delivery-orchestrator.s3of3.test.mjs` (the init `--dry-run` cases in `delivery-orchestrator.cases.mjs`). Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): token estimate in init --dry-run`.

---

### Task 9: Route comparison (no new config key)

**Files:**
- Modify: `bench/factory/cost.mjs` (`routes` subcommand)
- Modify: `skills/skill-insights/core/scripts/lib/factory.mjs` (`route(row)`), `si.mjs` (route column in `--json` rows)
- Modify: `bench/factory/README.md`, `skills/delivery-orchestrator/references/config.md` (`verification.model` per role is the routing switch; implementer tiers in `skills/implementer/core/config.default.json`)
- Test: `tests/validation/factory-cost.test.mjs` (routes cases)

**Interfaces:**
- Consumes: session `model` (Task 1), usage-entry `model` in transcripts (Task 2, for implementer subagent tiers).
- Produces:
  - `route(row): string` — `builder=<model|default>;author=<...>;evaluator=<...>` from the record's sessions (the most frequent model per role).
  - `cost.mjs routes --in a.json [--in b.json ...]`: per route `{route, n, pass_rate, median_tokens}` over the features present under every route; `pick`: the cheapest route whose pass rate is within 5 points of the best; routes with fewer than 10 shared features are listed with `pick: null` and "not enough features".
  - Subagent tiers: `si` prints tokens by `(stage, model)` so the implementer's `reasoning|standard|fast` choices can be read off the same run.

- [ ] **Step 1: Failing tests:** two synthetic runs over the same 10 features where route B is 30% cheaper and 3 points lower is picked; 6 points lower is not; features run under only one route are excluded from both; 9 shared features give `pick: null`.
- [ ] **Step 2:** Run `node --test tests/validation/factory-cost.test.mjs`. Expected: FAIL on the routes tests.
- [ ] **Step 3:** Implement; document the procedure: change `verification.model.<role>` on the bench repo's base branch (a reviewed config PR, as for any policy), run the dev features, compare, ship only a route that is picked; a refuted route is not shipped.
- [ ] **Step 4:** Re-run. Expected: PASS.
- [ ] **Step 5: Commit** `feat(bench): compare model routes on the same features`.

---

### Task 10: Exit-criteria runs (STOP and ask)

**Files:**
- Create: `docs/factory/spikes/efficiency-exit-<date>.md`
- Modify: `docs/factory/roadmap.md` (Phase 4 status), `docs/factory/specs/phase-4-efficiency.md` (revision 3: Rulings 2, 5, 9, 10, 12, 13, 15 as reconciliation notes)

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1: Model-free checks.** `node bench/factory/affected.mjs` and `--cases cases` (`misses: 0`, exit criterion 4); `node bench/factory/run.mjs --set tuning --fixture` and `--kind ui --set tuning --fixture` (structure unchanged); `node scripts/run-tests.mjs full`. Record outputs in the spike file.
- [ ] **Step 2: STOP and ask the user** before any model-backed run. Needed, each with its own go-ahead: (a) the baseline if Task 3 Step 6 has not run; (b) candidate runs of the cost set with Tasks 4-8 enabled, then `cost.mjs compare` (exit 1 and 2); (c) dev-bench catch rate after each change (`run.mjs --set tuning`, api and ui; Ruling 13); (d) route comparisons on the dev features (Task 9); (e) one seeded non-converging fix on the fixture app for exit 5 (hold before 60% of `budgets.feature.tokens`, from the record); (f) the sealed held-out bench once at the end (`run.mjs`, `run.mjs --kind ui`, api and cli every held-out defect caught, ui within its recorded Wilson interval: exit 3); (g) OffenFlow features, only if the user names a checkout and they are reported separately.
- [ ] **Step 3:** Record every result in the spike file with NOT RUN marked honestly; update the roadmap; leave the Phase 4 exit OPEN unless every criterion was run and met.
- [ ] **Step 4:** `node scripts/run-tests.mjs full`. Expected: PASS (confirm known flakes by rerunning them alone).
- [ ] **Step 5: Commit** `docs(factory): phase 4 results`.

---

## Decisions for the user

- **Model spend** (Task 3 Step 6, Task 10 Step 2): every factory run, bench run with the evaluator and route comparison.
- **The 10th feature:** the dev cost set has 8 distinct features (API `FEATURE-001..004`, UI `FEATURE-015..018`). Options: write two dev-only API specs, count second runs of two features, or add held-out API specs `FEATURE-005..006` to the cost set (run only at baseline and exit, never for selection). The plan assumes the first.
- **Bench repository:** the factory runs need the bench app as a GitHub repository with branch protection (`bench/factory/README.md`); which account and repo.
- **OffenFlow:** whether its features join the cost runs (reported separately).

## Not in this plan

- Regression-set scenario skipping by import closure (Ruling 10): needs a regression set first.
- Fix-loop model escalation and any `routing` key (Ruling 12).
- Roadmap context-hygiene items not in the spec (cache-stable prompt prefix, truncated tool output, minimal-diff rule): Task 2's tables show whether they matter; the per-brief random tag of the profile block (`factory.mjs:1188`) sits at the end of the prompt and is noted for that review.
- Graph or LSP navigation tools (spec non-goal unless measurement shows navigation dominates; the `orient` stage in Task 2 is that measurement).
