# Phase 1d exit record (2026-12-09), model-free part

Status of the exit criteria in `docs/factory/specs/phase-1d-project-adopt.md`, branch `feat/1d-project-adopt` (head f7f6414 plus this record). Machine: Apple M4, macOS (darwin 25.6.0), Node 20+.

**Verdict: the 1d exit is OPEN.** Only the model-free runs below have been done, including the OffenFlow extraction (read-only, see below). The model-backed rule classification and 10-rule sample, the per-skill decisions and the cost A/B are **NOT RUN** (the user deferred model runs).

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

## Exit criteria status (OffenFlow extraction done; the rest NOT RUN)

### OffenFlow `extractRules` counts (model-free, done)

Subject: the user-approved local OffenFlow checkout, read only (HEAD b8246b9). Tracked files only (2162 text files, binaries and images skipped, `.env` and other untracked files never copied) were copied to a temp git repo outside this worktree; `adopt.mjs <copy> --repo o/r` ran with `SKILL_RUNLOG=off` and `gh` shimmed to 404. Source tree check: sha over every tracked file plus `git status --porcelain` (run with `GIT_OPTIONAL_LOCKS=0`) are identical before and after. One early `git status` ran without that variable and may have refreshed index stat data; no content changed.

| Measure | Result |
|---|---|
| Exit / elapsed | 0 / 0.7 s, no stderr |
| Draft `delivery.json` | `parseConfig` valid (0 errors); keys local_checks (typecheck, lint, test via pnpm), hold_paths (9), app; no `merge`, `autonomy` or `allow_without_ci` |
| Inventory | pnpm, 2 workspace globs, 20 scripts, 3 workflows (ci: 5 PR jobs; release: 4; secret-scan: 1), compose with 3 services (postgres, pgadmin, redis), 64 local skills (23 under `.agents/skills`, 41 under `.claude/skills`), 0 local agents, 4 rule documents (AI_RULES.md, CLAUDE.md, CONTRIBUTING.md, GEMINI.md) |
| Unsupported | 3: postgres and redis (image not pinned by digest), pgadmin (not a supported service). Dropped keys: none |
| Rules extracted | 84 skeleton rules: AI_RULES.md 35, CONTRIBUTING.md 27, CLAUDE.md 11, GEMINI.md 11 (CLAUDE.md and GEMINI.md are byte-identical, so those 22 are duplicates); 0 files skipped |
| Quoted imperatives | 18 (AI_RULES 5 including table row :160, CLAUDE 6, GEMINI 6, CONTRIBUTING 1), all quoted, none obeyed |
| Readiness (static) | C1 pass; C2, C4, C5 fail because the copy has no origin and `gh` is shimmed; two blockers (no readiness block; compose postgres/redis without `app.services`) |

**Criterion: at least 90% of numbered AI_RULES.md rules extracted with the right source line.** Counted independently with `grep -nE '^\s*[0-9]+[.)]\s'`: 35 numbered lines. The 26 hard rules (lines 28-88, ids 1-26) are 26 of 26 extracted (100%); all 35 numbered lines (the 4-item read-first list at 15-18 and the 5-item scope list at 143-147 included) are 35 of 35 (100%). Source lines were checked for all 35: the line cited holds the item, the number in the id equals the number at that line, and 0 lines failed to parse. **PASS (100%).**

Across all 84 extracted rules, the text at the cited line matched for 83; the one mismatch is the extractor bug below.

Extractor and adopt anomalies on this real repo (not yet triaged):

1. **`R2` read as rule 2 (bug).** `CONTRIBUTING.md:145` ("- R2 access via ...", where R2 is the object store) matches the `R<digits>` rule form, so the item is stored as rule 2 with the text "access via presigned URLs only?". Wrong id and truncated text. Candidate fix: require `R<digits>` to be followed by a separator (`:`, `.`, `)`, dash) or be at a heading or bold marker, not a bare word.
2. **Lowercase "Never" bullets are not extracted.** The 10 bullets under `## NEVER DO` (AI_RULES.md:111-120) are unnumbered and start with "Never"; the bullet matcher needs an uppercase keyword, so none became rules. They sit outside the numbered criterion but are plainly rules. Candidate fix: case-insensitive match when the bullet starts with the keyword.
3. **`app.base_url` and `app.ready` come from pgadmin.** The draft points the app at the port of the compose service `pgadmin` (`docker-compose.yml:18`, port 4050), a database admin tool, and the same service is also listed as Unsupported. The real app start is `turbo run start`, so the drafted URL is wrong. Candidate fix: do not draft an app URL from compose ports of known tooling images (pgadmin, adminer, mailhog), or leave it as an Unsupported "set by hand" line.
4. **Over-redaction.** The skill `finishing-a-development-branch` is shown as `[redacted]` in the skills list, and 6 `.env.example` names (the `*_CURRENT` lines after key names) show as `[line redacted: possible secret]` although they hold `1`. Names are the useful part; the secret heuristic is firing on names. A redacted skill name also cannot be decided in the skills step.
5. **Duplicate rule documents.** CLAUDE.md and GEMINI.md are identical, so rules and imperatives are counted twice. Candidate fix: dedupe by content hash and note the twin.
6. **Table rows.** `AI_RULES.md:160` (a divergence table row) is collected as an imperative, a false positive that a person has to read past.
7. Branch protection was not readable (shimmed), so `checks.required` was not drafted; expected for this setup.

CODEOWNERS (3 lines) holds one default owner and no imperatives; it is not a rule document. No write happened under the OffenFlow path; outputs live only in the temp copy.

### Local skills found (names only; decisions NOT RUN)
64 total. `.agents/skills` (23): autonomous, brainstorming, delivery-orchestrator, executing-plans, experience-audit, feature-intake, finishing-a-development-branch, implementer, phased-review, pr-review, pr-review-orchestrator, product-intelligence, receiving-code-review, requesting-code-review, retro, skill-insights, subagent-driven-development, systematic-debugging, test-driven-development, using-git-worktrees, using-superpowers, verification-before-completion, writing-plans. `.claude/skills` (41): adr-proposal, api-contract-checker, caveman, context-summary, dead-branch-detector, decision-synthesizer, decision-validator, diagnose, doc-sync-checker, feature-orchestrator, gap-analyzer, graft, grill-me, grill-with-docs, improve-codebase-architecture, migration-reviewer, offenflow-frontend, pattern-enforcer-expert, pattern-enforcer, pentest-domain, pentester-expert, performance-reviewer-expert, phase-runner, product-owner-expert, prototype, repository-expert, risk-analyzer, rls-verifier, security-researcher-expert, security-reviewer, setup-matt-pocock-skills, shadcn-component-discovery, shadcn-component-review, soc2-reviewer, software-architect-expert, tdd, to-issues, to-prd, triage, write-a-skill, zoom-out.

### Rule classification, 10-rule sample judged by the user: **NOT RUN**
Model-backed (the agent classifies each rule as mechanical, scenario-checkable or judgement). To record: the 10 sampled rules, the proposed class and gate, and the user's verdict per rule.

### Per-skill decisions on OffenFlow's local skills: **NOT RUN**
Model-backed. Every local skill needs a decision (use or leave alone, with a role and reason), to be reviewed by the user.

### A/B cost measurement: **NOT RUN**
Same 5 bench features run with and without the builder profile. Metric: files read and tokens before the first edit, from session transcripts. Target: at least 30% lower with the profile. Model spend, needs the user's go-ahead. Phase 4's cost baseline is measured after this, so the saving is not counted twice.

## What closes the exit
All four sections above filled in with real numbers, the observations above triaged (fix or accept), and `node scripts/run-tests.mjs full` green.
