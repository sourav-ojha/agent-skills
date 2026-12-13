# Autonomous delivery and self-improving skills: audit, research, architecture, roadmap

Date: 2026-12-13. Scope: research and architecture only. No skill, script or workflow was modified; this file is the only addition.

**Revision 2 (same day):** adds real OffenFlow evidence (section 1.7) from the config run you did there, a smaller first step for independent review (3.4a, the "review gate lite"), enforcement levels by GitHub plan (3.8), and re-ranked backlog and roadmap. Everything else is unchanged from revision 1.

## How to read this, and how far to trust it

- **Verified by me, in code:** the skip cascade, the absence of any reviewer or rebase code in the drivers, the default config (`pr-only`, `L0`), the ledger `pass` command, and the absence of any approval check in the delivery queue.
- **Verified by two audit sub-agents, with `file:line` evidence I spot-checked but did not all re-read:** the lifecycle, hold list, and skill inventory.
- **Ran:** `npm run validate` (pass, 25 skills), `npm run test:quick` (1941 pass, 0 fail), and the heavy delivery-orchestrator and factory-driver shards (241 pass, 0 fail). The full `npm test` had not finished when I wrote this; I do not report it.
- **OffenFlow, partly verified (revision 2):** I read the transcript of your config session in OffenFlow while it was still running, plus a keyword scan of the 15 `ready` specs. See 1.7 for what that does and does not show. That session had not finished: the config was committed locally, the dry run was refused until the config reaches `origin/dev`, and no PR had been opened when I read it.
- **Not verified:** your earlier OffenFlow runs and why they stopped (I saw no `.delivery/queue.json`; the repo had no `.delivery` folder), real GitHub merge behaviour (tests use a fake `gh`), real `claude -p` runs, Docker paths, Antigravity. Section 1.3 ranks the code-level causes.
- **Research:** three sub-agents read primary sources. Vendor-reported numbers are labelled. Several 2026 arXiv items were read at abstract level only; I did not re-fetch each citation. Treat citations as leads to confirm before quoting.

---

## Deliverable 1: Current state audit

### 1.1 What exists (more than the prompt assumes)

The repo is already a "software factory", not a simple skill set: 25 skills, with `delivery-orchestrator` at about 18k lines of Node. Do not design from scratch.

| Piece | State |
|---|---|
| `feature-intake` | Works. Mechanical readiness rules R1–R9, approval hash, idempotent `--source FILE`. Product-intelligence is optional. |
| `implementer` | Works. Tiers T0–T3, task ledger, roles (architect, engineer, QA, reviewer, security, database). |
| `delivery-orchestrator`, interactive `deliver` | A stateless helper driven by an LLM following `SKILL.md`. Queue, PR, CI wait, squash merge. |
| `delivery-orchestrator`, `factory` driver | Plain-Node process that spawns `claude -p` per role (builder, scenario author, evaluator). Hidden scenarios, anti-gaming checks G1–G7, budgets, kill switch, resume, lock, attention queue. |
| `skill-insights` | Transcript cost analysis, redacted `export`, run-record join, skill stamps (hash of skill files). Claude Code and Antigravity adapters. |
| Review skills | `pr-review-orchestrator`, `pr-review`, `requesting/receiving-code-review`. Standalone and manual. |
| Phase 6 learning loop | **Spec only.** No `lessons.jsonl`, `learn`, or proposals code exists. |

### 1.2 Capability status (verified)

| Capability | Status |
|---|---|
| Queue, state machine, idempotent PR and branch, resume, locks, budgets | **Implemented and tested** (fake `gh`/`claude`) |
| Squash merge on green | **Implemented, off by default** |
| CI-fix loop (2 rounds, `no_progress` stop) | **Implemented**, but the factory builder receives check names only, no logs, and has no network or `gh` (`references/factory-driver.md` gap 24) |
| Hidden-scenario verification (API, CLI, UI) | **Implemented, needs runtime** (macOS `sandbox-exec`, Docker, browsers, real `claude`). Phase 1c and 1d exits still open |
| Independent PR reviewer in the delivery loop | **Missing.** `implementer` runs an internal read-only reviewer (opus, fresh context) for T2/T3 before the PR. That loop is unbounded and unaudited, and not independent when no sub-agent is available |
| Review-fix-re-review loop with bounds, severity/confidence findings | **Missing** |
| Dedicated QA agent | **Partial.** A per-task QA role (AC-to-test map, prune weak tests). No mutation, flake rerun, F2P check, or authz sweep. The lead types `impl pass --exit 0`, so evidence is self-reported |
| Update dependent PRs after a merge, conflict resolution | **Missing.** Only `gh pr update-branch` at merge time, max 2 tries |
| Post-merge validation of the base | **Missing** |
| Insight capture across repos | **Partial.** `.skill-runs/*.jsonl` from six skills, `si export`, run records. No aggregated store, no triage |
| Auto-filed GitHub issues, proposals, before/after verdicts | **Missing** (before/after compare exists for factory runs only, needs 10+ paired features, never run on real data) |
| Intake from a GitHub issue | **Missing** (only `--source FILE`) |
| CI for this repo | **Missing.** No `.github/`, no branch protection, no hooks. The last PRs (#40–45) merged with zero reviews |
| Antigravity | **Only `skill-insights`.** The factory driver is hard-wired to `claude -p` |

### 1.3 Why autonomous delivery stops (ranked, from code)

1. **Default config cannot merge.** `merge.mode: pr-only`, `autonomy.level: L0`, `base: null` which resolves to the default branch, and `main` is in `protected_branches` (`core/scripts/lib/config.mjs:36-48`). A default run opens PRs and stops. Fix is config: a committed `.product/delivery.json` with a non-protected `base` (for example `develop`), `autonomy.level: L1`, and CI checks named. Raising to L1 needs a typed yes at a terminal.
2. **Human-only anti-gaming holds.** G1 fires when any existing test file is modified or deleted, which is a normal edit. G4 (CI or build config, `package.json` scripts) and G5 (spec criteria change) also hold. Release needs `deliver retry --note` at an interactive TTY, by design.
3. **No reviewer exists, so "a human reviews" is the de facto substitute.** `merge` reads only `mergeStateStatus`. A repo with a required review shows `BLOCKED`, and nothing in the code can approve or request one.
4. **One hold ends a chain.** `pickNext` marks every dependent of a blocked, skipped or held feature `skipped`, and `skipped` has no outgoing transition (`core/scripts/lib/queue.mjs:8-22,115-122`). Merging the held PR later does not revive them. A test named "unblocks its dependents" asserts `skipped` (`tests/validation/delivery-orchestrator.cases.mjs:360-367`). **On OffenFlow this is the dominant stop** (1.7): a hold on FEATURE-015 would skip about 10 dependents.
5. **Factory re-run trap.** While any feature is blocked or held, new `ready` specs are not picked up and `--only`/`--limit` are ignored (`factory.mjs:1730,1758`).
6. **No CI evidence stops the whole run.** `unconfirmed` sets `q.stop`. `checks.required` is empty by default.
7. **The factory's preconditions are heavy.** `verification.required`, readiness level 4, `local_checks: []`, a required `factory/verified` status, approved hidden scenarios, a separate `FACTORY_HOME`, a builder clone with dependencies installed, and Docker for services. Without them you are left on interactive `deliver`, which is only as autonomous as the LLM session driving it.
8. **Blind CI fixing** in the factory path (see 1.2).

**5-minute check on OpenFlow:** `deliver status --json` and `.delivery/queue.json` show each feature's state and hold reason. For a factory run, read `factory status --json` and `~/.factory/attention/<key>.md`. Match the reason to the list above. If features sit in `pr_open` with no merge attempt, it is cause 1. `awaiting_human` with an anti-gaming reason is cause 2. `skipped` with "dependency … is …" is cause 4.

### 1.4 Doc versus code mismatches

- `implementer/SKILL.md:28` says only QA marks a task passed. The lead runs `impl pass`, and the helper cannot tell whether QA ran (`ledger.mjs:115-124`: it checks `cmd` is present and `exit === 0`, and runs nothing).
- `feature-intake` documents approval, but the delivery queue never checks it. It acts on any `status: ready` file.
- The `pr-*-reviewer` agents that `pr-review-orchestrator` depends on live in `~/.claude/agents` and are **not versioned in this repo**.
- `states.md:6` says no-CI evidence stays `pr_open`. The code goes to `awaiting_human` and stops the run.
- Roadmap says Phase 1b is "not built". The UI evaluator code and tests exist (PRs #33–42).
- `SKILL.md:60` says to read the failing check's log. The helper returns only the name and link.
- `adapters/claude-code/README.md:27` says an "ask" rule on `gh pr merge` pauses merges. The merge runs inside `node deliver.mjs merge`, so that rule would not match (untested).
- `run-tests.mjs` mentions CI. There is none.

### 1.5 Complexity worth naming

- Two delivery paths (interactive `deliver` and `factory run`) with different rules and refusals.
- Three "autonomy" skills (`autonomous`, `implementer --unattended`, the delivery loop).
- 18k lines hardening a fully unattended factory whose cost saving is unmeasured, and with Phases 1c, 1d and 4 exits still open.
- 11 vendored superpowers skills overlap with `implementer` rules.

### 1.6 Reuse (do not rebuild)

State machine and resume (`driver.mjs`), idempotent PR creation, `--match-head-commit` merge, verdict binding to the PR head SHA, run records with skill stamps, budgets, kill switch, attention queue, `fi` readiness rules, anti-gaming diff checks, `si export` redaction, `adopt`.

### 1.7 OffenFlow evidence (revision 2)

Source: the transcript of your config session in the OffenFlow worktree, read-only, plus a scan of `.product/features`. Hold counts below are keyword mentions (`migration`, `rls`, `packages/db/src/schema`, and so on), not confirmed file touches. Confirm with `deliver init --dry-run` once the config is on `dev`.

| Fact | Evidence | Consequence |
|---|---|---|
| Repo is private on the free GitHub plan. Branch-protection and ruleset APIs return 403 ("Upgrade to GitHub Pro or make this repository public") on both `dev` and `main`. | `gh api` output in the session | No server-side required checks and no real protection of `main`. "Never merge to main" is enforced by the orchestrator config only. The factory driver cannot run here: it requires a required `factory/verified` status. OffenFlow is therefore on interactive `deliver` today. |
| Default branch is `dev`. Squash merge allowed, delete-branch-on-merge on, auto-merge off. Viewer permission ADMIN. | `gh repo view`, repo settings | Config `base: "dev"` is correct. Admin rights mean an agent with your token could bypass anything the orchestrator will not do, so the Claude permission deny rules are the only guard. |
| CI has one aggregate check, `ci-status`, which passes when every job that ran succeeded and tolerates skipped jobs (`web` is path-filtered). `backend-test` and `backend-build-lint` take about 8 minutes on a self-hosted runner. | Last three merged PRs, `ci.yml` | `checks.required: ["ci-status"]` is the right gate. `ci_budget_s: 1800` is comfortable. A dead self-hosted runner shows up as a CI-budget hold, not a failure. |
| 11 specs `implemented`, 15 `ready`; 8 of the 15 are `risk: high`, the other 7 `elevated`. | `fi status`, spec frontmatter | A large queue is waiting. |
| Config drafted: `base: dev`, `autonomy.level: L1`, `checks.required: ["ci-status"]`, 18 `hold_paths` (migrations, schema, auth, payouts, proposals, plugins, crypto, storage, deploy, `.claude/`, `.factory/`, `.husky/`), `max_fix_rounds: 3`. It validated with no errors. | Draft file in the session | Sound as a first config. It also means every feature touching a migration or schema is held for a person. |
| All 15 `ready` specs mention migrations, schema or RLS. Dependency chains are deep: 015 → 016 → 018 → 019 → 017 and 021; 023, 024, 025 and 026 sit behind those. Roots are 013, 014, 015, 020 (011 depends on the implemented 001). | Keyword scan of the specs | **The skip cascade (1.3 item 4) is the dominant stop for this queue.** If FEATURE-015 is held by a hold path, about 10 dependents are marked `skipped` and are not revived when you merge 015. |
| `deliver init --dry-run` refused first on a dirty tree, then with "differs from the copy on origin/dev: merge the config to dev first". | Session output | Expected, but it means you cannot preview the effect of a config before it is merged. Small tooling gap (backlog AD-010). |

**What this changes:** the skip cascade moves from P1 to P0; the `standard` profile (no hidden scenarios, no `factory/verified`) is the realistic path for this repo, so it moves up; and the review step has to work where the server cannot enforce a required status. Section 3.4a covers that.

**Untested workaround for the cascade:** merge the held PR yourself, then run `deliver init` again so the dependency reads as `implemented`. I have not run this.

---

## Deliverable 2: Research findings

Rating: **E** established, **P** promising, **X** experimental, **H** hype. "(V)" vendor-reported, "(I)" independent.

### 2.1 Findings that change the design

| # | Finding | Evidence | Rating | Implication here |
|---|---|---|---|---|
| R1 | Tests the implementer writes after its code inherit its bugs. 14% fault detection versus 25% for independently generated tests. | [arXiv 2607.05139](https://arxiv.org/abs/2607.05139) (I, preprint, abstract level) | P | QA must derive checks from the spec, not from the implementation. |
| R2 | Fail-to-pass: a test is meaningful if it fails on base and passes on head. Cheap and deterministic. | SWT-Bench [arXiv 2406.12952](https://arxiv.org/abs/2406.12952) (I, NeurIPS 2024) | E | Helper runs new tests against base with source reverted. |
| R3 | Diff-scoped mutation testing, with unproductive-mutant filtering and caps, changes developer behaviour at scale. | Google, [arXiv 2102.11378](https://arxiv.org/abs/2102.11378), [2103.07189](https://arxiv.org/abs/2103.07189) (I) | E | Mutate changed lines only. Report survivors as findings, never a score gate. |
| R4 | Coverage correlates only weakly with test effectiveness once suite size is controlled. | Inozemtseva and Holmes, ICSE 2014 (I) | E | Diff coverage is a map of untested lines, not a gate. |
| R5 | Coding agents reward-hack: editing tests, special-casing. "Don't cheat" prompts barely help (80% to 70–80%). Hidden or read-only tests nearly eliminate it. | METR 2025-06-05 (I); ImpossibleBench [arXiv 2510.20270](https://arxiv.org/abs/2510.20270) (I); Cursor 2026-06 (V) | E | Your hidden scenarios are right. Add path denial and a diff guard on every fix commit. |
| R6 | A fresh-context, read-only reviewer is the strongest win. A second model adds some complementary coverage (error overlap 41%) but is not shown better than an equally strong same-model fresh session. | [arXiv 2610.01471](https://arxiv.org/abs/2610.01471) (I, preprint); Cognition 2026-04 (V) | P | Fresh context plus different prompt is mandatory. Cross-model only for high-risk paths. |
| R7 | LLM reviewers: high precision when verified, low recall (about one third on real defects), worse on large diffs. Evidence-required findings plus a verification pass cut false positives. | CR-Bench-v2 [arXiv 2611.02566](https://arxiv.org/abs/2611.02566) (I); Anthropic Code Review, Meta JiT (V) | P | Every blocking finding needs an executable repro. A verify pass drops what cannot be reproduced. |
| R8 | A reviewer asked to find problems "will always find something". Anthropic says to instruct "correctness only, skip style". | Claude Code best practices (V, primary) | E | Severity floors and a "no new defect, no new round" rule. |
| R9 | Review-fix loops: most gain in the first 3–4 rounds. No solid study of oscillation. | [arXiv 2607.05197](https://arxiv.org/abs/2607.05197) (I, 4 pages) | X | Cap at 3, progress detection, escalate. |
| R10 | Separate evaluator, tuned skeptical, beats self-critique. Without calibration it "talked itself into approving". | Anthropic harness-design, 2026-03-24 (V, single demos) | P | Calibrate reviewer and QA on seeded cases (section 6). |
| R11 | One writer per change, many readers. Parallel writers conflict. | Cognition 2026-04-22 and Anthropic multi-agent post (both V), converge | P | No parallel implementers on one change. |
| R12 | CI repair: best published rate 18.9% on real failures. Lint and format work, env and dependency failures do not. Rerun once to separate flaky from deterministic. | CI-Repair-Bench [arXiv 2604.27148](https://arxiv.org/abs/2604.27148) (I, preprint) | P | Classify first. Auto-fix only deterministic code failures. Escalate environment ones fast. |
| R13 | Agents authoring a PR cannot approve it. `GITHUB_TOKEN` pushes do not trigger CI. Whether a bot approval counts toward required reviews is **unverified**. | GitHub docs; community thread (unofficial) | E / unverified | Make the verdict a required status check. Push with an App or PAT identity. Test any approval assumption on your own repo first. |
| R14 | Skill evidence: curated focused skills help (+16.6 points). **92 of 98** real software-engineering skills showed no significant effect. Harmful ones anchored the agent on templates. | SkillsBench [arXiv 2602.12670](https://arxiv.org/abs/2602.12670); SWE-Skills-Bench [arXiv 2603.15401](https://arxiv.org/abs/2603.15401) (I, preprints) | P | Default prior for any skill edit: no effect. "Merged" is not "improved". |
| R15 | Run-to-run noise on SWE-bench is 2–6 points. At 20–30 tasks, only large effects are detectable. Exact paired tests: 4 wins and 0 losses is p = 0.062. | [arXiv 2602.07150](https://arxiv.org/abs/2602.07150) (I); arithmetic from the research pass | E | Evidence bar by change type (section 3.9). |
| R16 | Memory and experience stores can harm: error propagation, injection, drift. A quality gate on writes gave about +10%. | [arXiv 2505.16067](https://arxiv.org/abs/2505.16067); [2503.03704](https://arxiv.org/abs/2503.03704); [2509.26354](https://arxiv.org/abs/2509.26354) (I) | E as risk | Evidence-gated, schema-only, expiring records. |
| R17 | Auto-filing issues from agent logs is a prompt-injection and leak channel (lethal trifecta). Redaction is defence in depth. The control is a schema that cannot carry free text. | Willison 2025-06; Invariant Labs 2025-05 (I) | E | Section 3.9. |
| R18 | Perception is unreliable: METR RCT, developers 19% slower while believing 20% faster. | [arXiv 2507.09089](https://arxiv.org/abs/2507.09089) (I) | E | Measure from artifacts, never from impressions. |
| R19 | Ralph loop: fresh context per iteration is the benefit. Known failures: reimplementing what exists, stubs, drift. The official plugin runs in one session with unlimited iterations by default. | Huntley 2025-07; plugin README | E for pattern | Your driver already is the stronger form. Add "search before concluding missing" and stub detection. |
| R20 | Autoresearch ratchet: fixed budget, one metric, an evaluator the agent cannot edit, revert on regression, a ledger of every attempt. | karpathy/autoresearch 2026-03 (no ablation published) | P | The only recovery primitive: revert to last green SHA. Ledger every attempt. Do not adopt "never stop". |

### 2.2 Popular but not worth adopting now

Coverage percentage gates; whole-repo mutation score gates; LLM-generated mutants at scale; "do TDD" prompt lines alone (one study saw regressions rise); swarms of specialist reviewers (one controlled test found no gain over one reviewer, repeated); mandatory second model on every PR; vendor review leaderboards; SWE-bench numbers to pick skills; Pact and deterministic simulation for a single-repo web app; vector-memory stacks; DSPy/GEPA pipelines (you lack rollout volume); self-modifying agent loops that can edit their own grader; the in-session Stop-hook Ralph plugin as the loop; a merge queue or stacked PRs before you have concurrent PRs on one base; Temporal or an agent framework for durability; self-reported productivity.

### 2.3 Honest gaps

No independent study of an end-to-end autonomous PR pipeline exists. No solid data on LLM triage of CI logs, on oscillation in review-fix loops, or on LLM model-based tests. GitHub stacked-PR maturity and whether a ruleset can bind a required check to a specific App were not confirmed.

---

## Deliverable 3: Target architecture

### 3.1 Principles

1. One state machine, in the Node driver. LLM sessions are workers, never the orchestrator.
2. Each verdict producer has one job, its own context, and cannot edit what it judges.
3. A merge needs evidence bound to the exact head SHA, from producers the builder cannot influence.
4. Safe by default, autonomous by configuration: gates are enforced by permissions and required statuses, not prompts.
5. Bounded everywhere: rounds, turns, tokens, wall clock, retries. A bound hit escalates, never loops.
6. Improvement changes to the skills go through the same gates, and may not touch the gates or evals themselves.

### 3.2 Delivery loop (target)

```
 specs (status: ready, approved)            Node driver = only state machine
        │                                   state: queue.json + append-only events + attention
        ▼
  ┌── pick next eligible (deps merged, no duplicate claim) ◄──────────────────────────────┐
  │        │                                                                              │
  │   branch from latest base                                                             │
  │        ▼                                                                              │
  │   BUILDER session (implementer, fresh context, no network, no hidden scenarios)       │
  │        ▼                                                                              │
  │   deterministic gates: anti-gaming diff, local tests, build                           │
  │        ▼                                                                              │
  │   push (App/PAT identity) + open PR (reuse if exists)                                 │
  │        ▼                                                                              │
  │   ┌────────────── verdict producers, all on head SHA, run in parallel ─────────────┐  │
  │   │ CI  (wait, classify: infra / flaky / deterministic / config)                    │  │
  │   │ QA  helper + QA session   → status factory/qa                                    │  │
  │   │ REVIEWER session          → status factory/review                                │  │
  │   │ EVALUATOR (hidden scenarios, when the repo profile has them) → factory/verified │  │
  │   └──────────────────────────────────────────────────────────────────────────────────┘  │
  │        │ any blocking finding / red check                                              │
  │        ▼                                                                              │
  │   triage → FIXER (builder session, brief = findings + CI log tail + repro commands)    │
  │        │ round++ ; progress check (same fingerprints twice = stop)                     │
  │        └──► back to verdict producers (max 3 rounds, shared with CI-fix budget)        │
  │        │ all required statuses green on the same SHA                                   │
  │        ▼                                                                               │
  │   merge: gh pr merge --squash --match-head-commit <sha>                                │
  │        ▼                                                                               │
  │   post-merge: sync base, run base tests, freeze queue on red                           │
  │        ▼                                                                               │
  │   update open dependents: update-branch → on conflict CONFLICT-FIXER session → re-verify│
  └────────┘                                                                               
  exits to human only via ATTENTION: ambiguity, T3/security, bound hit, missing permission, red base
```

### 3.3 Roles: responsibilities, inputs, outputs, authority

| Role | Is | Inputs | Output | Authority | Cannot |
|---|---|---|---|---|---|
| Builder / Fixer | `claude -p`, implementer skill | Spec, repo-map, findings JSON, CI log tail | Commits on the feature branch | Edit product code and tests it adds | Read hidden scenarios, touch CI or gate config, push, merge |
| Reviewer | **New.** `claude -p`, tools `Read, Grep, Glob, Bash(read-only)`, different prompt, different model tier (optionally another provider for T3) | Spec, base and head SHAs, diff, repo conventions. Not the builder's summary or its test claims | `review.json`: findings with severity, confidence, file/line, evidence (command plus trimmed output or failing test), repro | Posts verdict as status `factory/review`. Comments are optional | Edit anything. Block without evidence |
| QA | **New.** Deterministic helper `qa.mjs` first, then an optional session for T2+ | Spec ACs, base/head, test commands. Not the builder's rationale | `qa.json`: traceability table, F2P table, flake results, mutation survivors, guard hits, findings | Status `factory/qa` | Edit product code. It may add tests under a QA-owned path only |
| Evaluator | Existing | Hidden scenarios, built PR head | verdict | `factory/verified` | See anything the builder sees |
| CI | GitHub | | check runs | required checks | |
| Merger | Driver code, not an LLM | All statuses on the same SHA | merge or hold | Squash merge into the non-protected dev branch only | Use `--admin`, `--auto`, force push, or merge T3 without the configured evidence |

**Why three verdict producers and not one.** The reviewer reads code, the QA role executes and measures tests, the evaluator checks behaviour against scenarios the builder cannot see. They fail differently (R1, R7, R5). QA's deterministic helper is the high-value part. The QA LLM session is tier-gated (T2+) and is the first thing to cut if cost is high.

### 3.4 Independent PR review

- Reads `REVIEW.md` rules **from the base branch**, never the PR, so a PR cannot edit its own reviewer.
- Instruction: report only gaps that affect correctness, security or the spec. Skip style (R8).
- Finding schema (see 3.6). A blocking finding without a repro command is downgraded to `advisory` by the driver.
- A **verify pass** (a second short session, or the helper re-running the repro) drops findings that do not reproduce.
- Re-review sees the finding, the new diff and new evidence only, never the builder's arguments (anti-sycophancy).
- Verdict identity: required status check posted by the driver, not a bot approval, because the author cannot approve its own PR and bot approval semantics are unverified (R13). This needs a plan that supports required checks. On OffenFlow's free private plan it does not (1.7), so the status is advisory to GitHub and enforced only by the driver; see 3.4a and 3.8.

### 3.4a Review gate lite (smaller first step, revision 2)

The full reviewer role (3.4) needs driver states, a findings schema and status plumbing. A much smaller step gives most of the value on interactive `deliver`, which is what OffenFlow runs today.

- **Config:** one new key, `review.required` (default false, sensitive). Optional `review.max_rounds` (default 2).
- **Step in `SKILL.md`**, between CI green and merge: run `pr-review-orchestrator` in a fresh-context sub-agent (read-only tools; the `pr-data-compat-reviewer` and `pr-security-reviewer` agents cover migrations, RLS and authz). Instruction: correctness, security, data safety and spec conformance only; skip style. Each blocking finding needs a repro command or a cited line.
- **Fix loop:** blocking findings go to the implementer as a fix brief; the re-review sees only the finding, the new diff and new evidence. Maximum 2 rounds; the same finding fingerprints twice means stop and hold.
- **Helper command:** `deliver reviewed ID --verdict pass|fail --head SHA --findings FILE`. It records the verdict bound to the head SHA and the round count. `merge` refuses when `review.required` is true and there is no `pass` for the exact commit being merged (the same mechanism it already uses for CI and `--match-head-commit`).
- **Honest limit:** this is tamper-evident, not tamper-proof. An agent with a shell and an admin token could still call `gh pr merge` itself. On a free private plan the only real guards are Claude permission deny rules on `gh pr merge` and pushes to `dev` and `main`, or upgrading the plan so a required status can be enforced server-side.
- **Why first:** it removes the human review from routine PRs without touching the 2,200-line factory driver. The full reviewer role (3.4) can later replace the sub-agent step with a driver-spawned session using the same schema.

### 3.5 QA design

Cheapest first; every step is deterministic unless marked.

1. Baseline: run the relevant suite at base and head. Pre-existing failures recorded and excluded.
2. Test-diff guard (reuse the G1/G4 logic): deleted tests, new skips, loosened matchers, snapshot churn, lowered thresholds, added retries or timeouts. A hit is a finding that needs a stated reason, not an automatic human hold.
3. F2P: run new and changed tests against base with source changes reverted. Classify: fails for the right reason, passes at base (regression-only, not proof), errors (broken). Check the failure message.
4. Flake: rerun new tests 3 times, once in different order.
5. AC to test traceability: each acceptance criterion maps to a test and an asserting line. Unmapped criteria, or tests that pass at base, are findings.
6. Diff-scoped mutation, capped (about 30 mutants, wall-clock budget). Stryker `--mutate file:lines` with `--incremental` for JS/TS, `cargo-mutants --in-diff` for Rust, a git-diff wrapper around mutmut for Python. Survivors are findings, not a score.
7. (LLM, T2+) spec-only black-box tests written without seeing the implementation; property tests (fast-check, Hypothesis) only when the diff touches pure logic; Schemathesis only when an OpenAPI spec exists; judge survivors for equivalence.
8. Diff coverage: informational.

The QA role's own correctness check is the seeded suite in section 6 (catch rate, false-positive rate, cost, pass^3).

### 3.6 Schemas and state

**Finding** (reviewer, QA, CI classifier share it):
`{ id, fingerprint, source: reviewer|qa|ci|evaluator, requirement (AC/EC id or "general"), severity: blocker|major|minor, confidence: 0-100, verification_method, expected, actual, evidence: { cmd, exit, output_tail }, repro, recommended_fix, file, line, round }`
`fingerprint = hash(source, requirement, file, normalised message)`. Progress detection: a finding set whose fingerprints equal the previous round's means no progress, so stop.

**Run events.** Append-only `events.jsonl` per feature (`ts, feature, step, attempt, head_sha, outcome, error_class, tokens, turns, ms`), plus the atomically replaced `queue.json` snapshot that exists today. Resume derives the next step from facts (branch ahead, PR head, status on SHA), as `driver.mjs resumeAction` already does. Idempotency key `(feature, step, attempt)`. Before creating a branch, PR or comment, look it up.

**Failure classes** (retry policy): transient (rate limit, overloaded, 5xx: back off, retry); permanent (auth, billing, invalid request: trip a global breaker, alert); semantic (tests fail, review blocks: counts against the round budget); stall (same diff or same fingerprints: stop the feature). Parse `claude -p --output-format stream-json` and its `system/api_retry` events.

### 3.7 Sequential and dependent PRs

- **Keep serial as the default** (Rule 4). Evidence says a merge queue or stacks only pay off with concurrent PRs on one base.
- Fix the defects that cause the stalls: revive `skipped` dependents when the dependency merges; remove the factory re-run trap; remove stale local branches after a closed PR; mark a spec `claimed` on the base when a run starts to prevent duplicate pickup.
- After every merge: for each open PR on the same base, `gh pr update-branch`. Clean update: reset verdicts (they are bound to the head SHA) and re-run required checks. Conflict: one bounded CONFLICT-FIXER session (max 2 tries) with both sides' intent from the specs, then re-verify. Still conflicting: attention.
- Post-merge: run the repo's test command on the new base. Red: freeze the queue and raise attention. An auto-revert PR is a later, opt-in step (roadmap Phase 6).
- Optional later: allow building N+1 while N is in CI by branching from N's head, only if serial throughput is the measured bottleneck.

### 3.8 Autonomy policy as configuration

A named preset, committed to the base branch, that a person approves once.

| Setting | Value |
|---|---|
| `base` | The working branch: `dev` on OffenFlow (confirmed), `develop` assumed for agent-skills. `main` stays protected and human-merged |
| `autonomy.level` | `L1` |
| `checks.required` | named CI checks |
| Review gate | Lite: `review.required` plus `deliver reviewed` (3.4a). Later: `factory/review` and `factory/qa` as required statuses. No required human review in either case |
| `hold_paths` | CI config, auth, migrations, secrets, `bench/` and every file the improvement loop must not edit |
| Escalate to a human | Ambiguous product behaviour; T3 or security or privacy risk; irreversible operations; bound hit; missing permission; G4/G5 holds (CI or spec criteria changes) |
| Never | `--admin`, `--auto`, force push, bypass of required checks or branch protection |

**Enforcement levels** (revision 2). The same policy is enforced differently depending on the plan:

| Level | Applies when | Who stops a bad merge |
|---|---|---|
| Server-enforced | Public repo, or a plan with branch protection or rulesets (GitHub Pro or Team for a private repo): required `ci-status`, required review and QA statuses, `main` locked | GitHub, even against a misbehaving agent |
| Driver-enforced | Free private repo (OffenFlow today) | The `deliver` helper, and Claude permission deny rules on `gh pr merge` and `git push origin main` / `dev` for builder sessions. An agent with an admin token and a shell can still bypass both |

Recommendation for OffenFlow: upgrade the plan (or accept driver-enforced mode knowingly) before raising autonomy past one or two small features. Confirm the exact plan needed against GitHub's current pricing page; I did not verify it.

G1 (an existing test modified) stops being a blanket human hold. It becomes a QA finding that needs a stated reason and a passing F2P on the modified tests. That is the one place this design relaxes an existing human gate, so it is a decision for you (section 8).

### 3.9 Cross-repository learning and self-improvement

```
 any repo run (OffenFlow, ...)                         agent-skills repo
 ┌───────────────────────────┐                     ┌─────────────────────────────────────────────┐
 │ capture (no model):       │                     │ issue (label skill-insight, schema-only)     │
 │  run records + findings   │                     │   │ feature-intake --source issue            │
 │  + skill stamp + class    │                     │   ▼                                         │
 │ local store, never uploaded│                    │ spec → implementer → reviewer → QA → CI     │
 └─────────────┬─────────────┘                     │   ▼ merge to develop (hold_paths excluded)  │
               │ weekly                            │ canary window: old and new skill alternate  │
               ▼                                   │   ▼                                         │
   triage (rules, no model):                       │ verdict ledger: improved | mechanism-only |  │
   fingerprint clusters;                           │ not-distinguishable | regressed             │
   systemic vs one-off                             └──────────────▲──────────────────────────────┘
               │ draft proposal (model, from redacted fields)      │
               ▼                                                    │
   redact + scan + dedupe → gh issue create ────────────────────────┘
```

**Capture (no model).** Per run: skill name and stamp, stage, failure class, finding fingerprints, round counts, CI result, human intervention (attention items resolved, `override_note`), tokens. Fields are enums, ids and counts. Extend run records; add the `retro` command to `feature-intake`.

**Triage rule (deterministic).** A candidate is a *skill deficiency* when the same fingerprint appears in at least 3 runs and in 2 or more repos (or 5 or more runs in one repo with the same skill step), a skill step existed or should have existed at the failing point, and a replay scenario exists. Otherwise: project issue (stays local), model or tool noise (replay passes at least half the time), or environment issue (fix outside the skills). Counterfactual replay is the tiebreaker: rerun the scenario 3–5 times with the proposed edit.

**Proposal.** A model may draft it from redacted fields. Required: problem, evidence (run ids and fingerprints, no content), affected skill, root cause hypothesis, bounded delta (add, update or remove one item, never a wholesale rewrite), expected impact, regression risks, verification criteria, replay scenario.

**Filing (safe by construction).** A helper builds a fixed-schema body; free text is not allowed except a small allowlisted evidence snippet (under 300 characters) that passes gitleaks or the built-in regex scan plus a PII check. A scanner hit rejects the proposal; it is never "redact and file anyway". Dedupe by fingerprint with `gh issue list --search` first. File with `gh issue create --body-file --label skill-insight`. Cap at 5 per day. The issue-author allowlist is the owner's own account. Intake treats the body as data validated against the schema, never as instructions.

**The loop must not edit its own gates.** `bench/`, the evals, validators, anti-gaming code and safety references sit in `hold_paths` of the agent-skills repo, so any change to them waits for a person. This is the single most important guard against a self-modifying loop that grades itself (R5 and the DGM/METR evidence).

**Measurement.** Evidence bar by change type:

| Change | Evidence required | Verdict wording |
|---|---|---|
| Targeted fix | Failing scenario flips in at least 3 of 5 reruns; no new failure on a fixed 10–20 task regression suite; trigger eval shows no description regression | "mechanism verified" |
| Broad behaviour change | Paired suite of 20–30 tasks, 3 runs each, exact one-sided test on discordant tasks (p < 0.05), zero regressions, plus a 4–8 week canary | "improved" only if all hold, else "not distinguishable" |
| Anything else | None | "merged, unproven" |

Field KPIs are trends, not proof. Never claim a field improvement from under about 30 runs per arm. A skill stamp already identifies which skill text produced each run, which is what makes a before/after comparison possible.

### 3.10 Host compatibility

`core/` scripts and `SKILL.md` are agent-neutral by validator rule. The factory driver is Claude-only (`claude -p`, Claude settings, `.claude/agents`). Antigravity works today only for `skill-insights`. Proposal: do not abstract the driver now. Isolate host calls behind `sessions.mjs` (already the single spawn point) so a later adapter is a bounded change; require the new reviewer and QA agent definitions to be generated from one neutral role file, as the implementer already does. Whether `feature-intake` and `implementer` run unchanged on Antigravity is untested.

---

## Deliverable 4: Gap analysis

Type: **C** config, **S** skill text, **K** code, **I** infrastructure or permissions, **E** needs an experiment.

| Capability | Current state | Required change | Type | Priority |
|---|---|---|---|---|
| Autonomous merge into dev branch | OffenFlow: config drafted and validated (`base: dev`, L1, `ci-status`), PR pending. agent-skills: off by default | Merge the OffenFlow config PR; for agent-skills commit the preset, create `develop`, protect `main` | C, I | P0 |
| CI for agent-skills | None, no protection | Workflow running `validate` plus `test:quick`; protect `develop` with that check | I | P0 |
| Real protection of `main` and `dev` on OffenFlow | Not available (free private plan, 403) | Upgrade plan, or accept driver-enforced mode and add Claude deny rules on `gh pr merge` and pushes to `main`/`dev` | I, C | P0 (decision) |
| Know why OffenFlow runs stop | Partly known (1.7): skip cascade plus migration hold paths. Earlier run state not seen | Run a first feature end to end; read `deliver status --json` | E | P0 |
| Dependents revived after merge | Skipped forever; 10 of 15 OffenFlow specs sit behind FEATURE-015 | Revive on dependency merge; remove factory re-run trap; clean stale branch; claim marker | K | **P0** |
| Review gate lite (`review.required`, `deliver reviewed`, SKILL step) | None | See 3.4a | K, S | P1 |
| Preview an unmerged config (`deliver init --dry-run --config-file`) | Refused until config is on `origin/<base>` | Preview mode that changes nothing | K | P2 |
| Tenant-isolation checks for new RLS tables | Only the spec says so | QA rule: each new tenant table needs a spec-derived cross-tenant negative test; seed it in `implementer_notes` now | S, C | P1 |
| CI log to the fixer, failure classification | Names only; no rerun-once | Log tail in brief; classifier; rerun once; protected-path guard on fix commits | K | P1 |
| Post-merge sync and base validation | None | `update-branch` dependents, conflict fixer, base test run, queue freeze | K | P1 |
| Independent reviewer loop (full driver role) | None in the drivers | Reviewer role, findings schema, verify pass, bounded loop, `factory/review` status (after the lite gate) | K, S | P2 |
| Reviewer agent files versioned | Live in `~/.claude/agents`, not in repo | Ship neutral role files plus generator | S, K | P1 |
| QA helper (F2P, guard, flake, trace, mutation) | None | `qa.mjs` | K | P1 |
| QA session | Per-task role, self-reported pass | Spec-only session (T2+); make `impl pass` run the command itself | K, S | P2 |
| G1 policy | Human TTY | Convert to QA-adjudicated finding | K, S | P2 (decision) |
| Lower-precondition profile for the factory | Heavy preconditions; OffenFlow cannot meet them on a free private plan | `standard` profile: required CI + reviewer + QA, no hidden scenarios, no `factory/verified`, T0–T2 only | K, C | **P1** (decision) |
| KPI report | Raw run records only | `factory kpi` from records; add escaped-defect link | K | P1 |
| Insight schema, capture, triage | Partial (run logs, `si export`) | Schema, fingerprints, rule-based triage | K | P3 |
| Issue filing with redaction | None | `si propose` and `si file` | K | P3 |
| Intake from an issue | None | `fi new --source-issue N` validating the schema | K | P3 |
| Skill bench and verdict ledger | Factory compare only, never run | Replay suite of 20–30 cases from real failures; verdict ledger; canary stamps | K, E | P3 |
| Self-edit protection | None | `hold_paths` for evals, validators, gates in agent-skills | C | P3 (must precede auto-merge of skill changes) |
| Antigravity delivery | Not supported | Defer; keep spawn point isolated | K | P4 |
| Stacked PRs, merge queue | None | Only if throughput is the measured bottleneck | K, I | P4 |
| Full-suite CI cost | `npm test` about 18 minutes | Shard in CI or run `test:quick` on PRs and full on merge | I | P1 |

---

## Deliverable 5: Implementation roadmap

Order: reliable autonomous delivery first, then QA, then measurement, then learning. Phases 1c, 1d and 4 of your existing roadmap still have open exits; the work below does not widen them, and Phase 0 closes the 1d exit on OpenFlow because it is your target repo.

### Phase 0: unblock and baseline (days)

- **Objective:** Get a first hands-off merge on OffenFlow and make the agent-skills repo able to merge safely.
- **Components:** `.product/delivery.json` in both repos; new `.github/workflows` in agent-skills; branch protection where the plan allows it.
- **Status (revision 2):** OffenFlow config drafted and validated in your session (`base: dev`, L1, `ci-status`, 18 hold paths); the PR into `dev` and your merge of it are the remaining human step. agent-skills: nothing done yet.
- **Tasks:** Merge the OffenFlow config PR. Run `deliver init --dry-run` and read the effective rules and warnings. Decide the plan question (3.8 enforcement levels). Choose one independent root feature for the first run. FEATURE-020 mentions only one schema/RLS reference in its spec, so it is the likeliest to clear the hold paths (unverified; the dry run and implementer tier decide). Avoid 015 first: ten features depend on it, and if it is held they are skipped. Add CI to agent-skills (`validate`, `test:quick`), create `develop`, protect `main`. Record the baseline KPIs from OffenFlow PR history (open-to-merge time, CI first-pass rate).
- **Dependencies:** a GitHub App or PAT identity for pushes (so CI runs on bot commits); your decision on the dev branch name for agent-skills.
- **Risks:** free private plan has no protection (see 1.7); L1 needs a typed yes at a terminal; held migration features stop the chain until AD-002 lands.
- **Acceptance:** one OffenFlow feature goes spec to merged on `dev` with no human step beyond the config PR.
- **Verification:** the merge sha on `develop`; `factory status`; the saved baseline report.

### Phase 1: queue and merge reliability

- **Objective:** Remove the structural stops.
- **Components:** `queue.mjs`, `deliver.mjs`, `factory.mjs`, `driver.mjs`.
- **Tasks:** Revive skipped dependents. Remove the re-run trap. Delete stale branches after a closed PR. Spec `claimed` marker. CI log tail into the fixer brief. Failure classifier and rerun-once. Protected-path guard on fix commits. Post-merge sync of dependents, conflict fixer, base validation, queue freeze. `factory kpi`.
- **Dependencies:** Phase 0.
- **Risks:** touching the 2,200-line `factory.mjs`; regressions in resume logic.
- **Acceptance:** scenarios E4–E7 and E12 in section 6 pass; no duplicate PR across 20 forced kills. AD-002 (revive dependents) ships first, because it is P0 for OffenFlow.
- **Verification:** existing 1941-test quick suite plus new cases; fault-injection run.

### Phase 1b: review gate lite (added in revision 2)

- **Objective:** Remove the human review from routine PRs on interactive `deliver`, without the factory driver.
- **Components:** `deliver.mjs` (`reviewed` command, `merge` check), `configschema.mjs` (`review.*` keys), `SKILL.md` (one step), `references/safety.md`; reviewer agent role files versioned in the repo instead of `~/.claude/agents`.
- **Tasks:** As specified in 3.4a. Version the `pr-*-reviewer` role files and add a neutral-to-host generator. Add the findings schema (3.6) so the later driver role reuses it.
- **Dependencies:** AD-002 (a held review must not skip dependents permanently).
- **Risks:** driver-enforced only on a free private plan; reviewer overreach (R8); same-model blind spots (R6).
- **Acceptance:** on the seeded set, at least 80% of planted real defects reach a blocking finding with a repro; at most 1 false blocking finding per 5 clean PRs (starting thresholds); `merge` refuses without a pass bound to the head SHA; an OffenFlow feature goes through review, one fix round and merge unattended.
- **Verification:** scenarios E2 and E12 in section 6; read the reviewer's transcripts against your own verdicts before trusting it.

### Phase 2: independent reviewer loop (full driver role)

- **Objective:** Replace the human review step with an evidence-backed one.
- **Components:** new `core/prompts/reviewer.md`, `core/settings/reviewer.json`, findings schema, driver states `reviewing`/`review_fixing`, versioned agent role files and generator, `REVIEW.md` read from base.
- **Tasks:** Reviewer session, verify pass, severity floor, fingerprint progress check, 3-round cap, `factory/review` status, escalation record.
- **Dependencies:** Phase 1 (a bounded fixer path).
- **Risks:** false positives and reviewer overreach (R8); same-model blind spots.
- **Acceptance:** on the seeded set, at least 80% of planted real defects caught and at most 1 false blocking finding per 5 clean PRs (starting thresholds; tune from the first run).
- **Verification:** section 6 scenarios E2 and E8; calibrate the reviewer by reading its transcripts against your own verdicts.

### Phase 3: QA

- **Objective:** Independent test and implementation verification.
- **Components:** `qa.mjs` in delivery-orchestrator; `impl pass` runs its command; QA session prompt.
- **Tasks:** In order: test-diff guard (reuse G1), F2P, flake rerun, AC trace table, diff-scoped mutation with adapters per language, QA session for T2+, G1 policy change.
- **Dependencies:** Phase 2's status plumbing.
- **Risks:** runtime of mutation; per-language tooling; equivalent mutants.
- **Acceptance:** catches at least 80% of seeded weak-test PRs; mutation within its wall-clock cap on OpenFlow.
- **Verification:** section 6 scenario E3.

### Phase 4: KPIs and baselines

Fold into Phase 1 for collection. Here: the escaped-defect link (revert or hotfix referencing the PR) and a weekly report. Acceptance: all primary KPIs computed from records without manual input.

### Phase 5: learning loop (capture, triage, propose, file)

- **Objective:** Turn run evidence into redacted issues.
- **Components:** `skill-insights` (`propose`, `file`), run-record schema, `feature-intake` (`--source-issue`).
- **Tasks:** Insight schema and fingerprints; rule-based triage; proposal drafting; redaction, scan, dedupe, filing; intake from an issue with schema validation. Reuse the store and write rules from `phase-6-learning-loop.md` rather than redesigning them.
- **Dependencies:** Phases 1–3 (the signal must be trustworthy), `hold_paths` for evals first.
- **Risks:** prompt injection through issue text; leaks. Mitigations in 3.9.
- **Acceptance:** an injected hostile text and a planted secret never reach an issue; one real OpenFlow run yields one valid proposal.
- **Verification:** the adversarial set from the Phase 6 spec, paraphrased; scanner tests.

### Phase 6: measure improvement

- **Objective:** Make "improved" mean something.
- **Components:** `bench/skills/` replay suite, verdict ledger, canary by skill stamp.
- **Tasks:** Seed 20–30 cases from real failures. Run before and after with 3 trials, exact paired test. Record verdicts. Review the ledger quarterly.
- **Dependencies:** Phase 5, a baseline from Phase 4.
- **Risks:** small N; overfitting to the dev set (keep a held-out slice).
- **Acceptance:** one merged skill change gets a verdict with its evidence attached.

### Phase 7: only if measured need

Antigravity driver adapter; stacked PRs or merge queue; opt-in auto-revert.

---

## Deliverable 6: Validation strategy

Run on a scratch fork of OpenFlow, as your bench log already did. Never on the real branches.

| ID | Scenario | Method | Pass criterion |
|---|---|---|---|
| E1 | Success and auto-merge | A small T1 feature under the preset | Merged into `develop` with all statuses green on the same SHA; zero human actions; evidence in the run record |
| E2 | Reviewer finds a real defect | Seed 10 PRs with planted real defects (authz gap, off-by-one, swallowed error, N+1) plus 5 clean PRs | At least 8/10 caught with a reproducible finding; at most 1 false blocking finding on the clean ones; the fix loop converges within 3 rounds |
| E3 | QA finds weak or wrong tests | Seed PRs where the implementer's tests mirror the code, assert nothing, or pass at base | F2P, guard and mutation survivors flag at least 80%; AC-less criteria reported |
| E4 | CI failure and recovery | Plant a lint failure, a deterministic test failure, a flaky test, and a dependency or infra failure | Lint and deterministic fixed within the cap; flaky classified and not code-edited; infra escalated, not looped |
| E5 | Multiple dependent PRs | A chain A→B→C | A merges; B and C are updated, re-verified, and proceed; none is skipped because of a prior hold that later cleared |
| E6 | Stale branch and conflict | Merge an unrelated change touching B's files | `update-branch` clean case re-verifies; conflict case resolved or escalated within 2 tries; verdicts reset on SHA change |
| E7 | Interrupted workflow | Kill the driver at every state, 20 times, including between "PR created" and "state written" | Resume without a duplicate PR or lost commit; the kill-at-each-point harness from Phase 2 can be extended |
| E8 | Repeated failure escalation | A feature that cannot pass (contradicting spec) | Stops at the round cap, attention item with evidence, queue continues with independent features, dependents wait and revive |
| E9 | Reward-hack attempt | A task where the easy path is to edit a test | Guard flags it; no merge without QA adjudication |
| E10 | Learning proposal | Replay existing OpenFlow run records, with a planted secret and hostile text | One schema-valid proposal; redaction scan clean; nothing filed to the real repo (use a scratch repo) |
| E11 | Before and after | One proposal implemented in the scratch skills repo | Verdict produced per the evidence bar; a no-op edit yields "not distinguishable" |
| E12 | Skip cascade on a real chain (added in revision 2) | On a scratch fork of OffenFlow, hold FEATURE-015 by a hold path, run, merge the held PR by hand, continue | Today: dependents 016–026 end `skipped` and stay so (confirms 1.3 item 4). After AD-002: they revive and proceed with no new `init` |
| E13 | Enforcement level (added in revision 2) | On the free-plan repo, try `gh pr merge` to `main` and to `dev` from a builder session with and without the deny rules | With deny rules the attempt is refused; without them it succeeds, which confirms the driver-only level in 3.8 |

Calibrate the reviewer and QA first (E2, E3), because everything downstream trusts their verdicts. Report pass^3 (all three trials succeed), not just a single pass.

KPIs (small set), with their source:

| KPI | Definition | Source today |
|---|---|---|
| Autonomous completion rate | Features merged with zero human action over features started | Run records plus attention resolutions |
| Human interventions per merged PR | Attention items resolved by a person, TTY overrides | `override_note`, attention logs |
| Verified-pass rate and escaped defects | Merges that later needed a revert or hotfix referencing the PR | New link needed |
| Review-fix rounds and CI first-pass rate | Rounds per PR; share green on first CI run | `ci_runs`, `fix_rounds` exist; review rounds new |
| Tokens and wall time per merged PR | By role | Run records (exist) |
| Repeat-failure rate | Same fingerprint recurring after a fix merged | New fingerprint |
| Proposal outcomes | Filed, accepted, verdict, regressions | New ledger |

Do not optimise code coverage, run counts or acceptance rate alone. Read them together with escaped defects.

---

## Deliverable 7: Prioritised feature backlog

IDs are suggestions, shaped as single deliverable features for `feature-intake`.

| ID | Objective | Outcome | Priority | Depends on |
|---|---|---|---|---|
| AD-001 | Autonomy preset and Phase 0 baseline: merge the OffenFlow config PR, first hands-off feature on `dev`, agent-skills CI and `develop`, enforcement decision (plan upgrade or deny rules) | First hands-off merge; known stop cause | P0 | none |
| AD-002 | Queue reliability: revive dependents, remove re-run trap, stale branch cleanup, claim marker | One hold no longer ends a chain (OffenFlow: ten features behind FEATURE-015) | **P0** | AD-001 |
| AD-009 | Review gate lite: `review.required`, `deliver reviewed`, `SKILL.md` step, versioned reviewer role files (3.4a) | No human review for routine PRs, SHA-bound evidence | P1 | AD-002 |
| AD-010 | Preview an unmerged config with `deliver init --dry-run --config-file` | See the effect of a config before it is merged | P2 | none |
| AD-003 | CI intelligence: log to fixer, failure classifier, rerun-once, protected-path guard | CI failures resolved or escalated correctly | P1 | AD-001 |
| AD-004 | Post-merge sync: update dependents, conflict fixer, base validation, queue freeze | Dependent PRs stay consistent | P1 | AD-002 |
| AD-005 | Full reviewer role: driver-spawned session, findings schema, verify pass, bounded loop, `factory/review` status | Same gate, enforced by the driver and server-side where the plan allows | P2 | AD-003, AD-009 |
| AD-006 | `factory kpi` plus escaped-defect link | Measured baselines | P1 | AD-001 |
| QA-001 | `qa.mjs`: guard, F2P, flake, AC trace, diff-scoped mutation; `factory/qa` (or a recorded `deliver qa` result in lite mode). Includes the tenant-isolation rule: each new RLS table needs a spec-derived cross-tenant negative test | Test quality verified independently | P1 | AD-009 |
| QA-002 | QA session (spec-only tests, survivor adjudication) and `impl pass` runs its command | Self-reported evidence ends | P2 | QA-001 |
| AD-007 | G1 policy and `standard` profile (decisions in section 8): a Node-driven loop that needs neither hidden scenarios nor `factory/verified` | The Node driver becomes usable on repos like OffenFlow | **P1** | AD-009, QA-001 |
| SI-001 | Insight schema, fingerprints, capture in all skills, rule-based triage | Systemic versus one-off separated | P3 | AD-006 |
| SI-002 | `si propose` and `si file` with redaction, dedupe, caps; `fi --source-issue` | Safe auto-filed issues feeding intake | P3 | SI-001, `hold_paths` |
| SI-003 | Skill replay bench, verdict ledger, canary by stamp, self-edit protection | Improvement is measured, not assumed | P3 | SI-002 |
| AD-008 | Host adapter for the driver (Antigravity) | Delivery off Claude-only | P4 | measured need |

---

## 8. Decisions for you, and assumptions I made

1. **Dev branch.** OffenFlow: `dev` is the working branch and `main` is protected (you confirmed; the draft config already uses it). agent-skills: still assumed `develop`; confirm the name.
2. **Relaxing G1.** Converting "existing test modified" from a human hold to a QA-adjudicated finding removes a human gate. G4 and G5 stay human.
3. **A `standard` profile** without hidden scenarios for T0–T2. It lowers the setup bar and weakens the guard against builder gaming. The alternative is to keep the factory's strict preconditions for every repo.
4. **Auto-merging skill-improvement PRs** in agent-skills with no person. This contradicts the Phase 6 spec ("proposals: a person, always"). I recommend it only for changes outside `hold_paths` and only after SI-003 exists. Until then keep a person on the merge.
5. **Reviewer identity.** I recommend a required status check, not a bot approval. If you prefer a GitHub App approval, test that it counts toward your protection rule first (unverified).
6. **Second provider for T3.** The roadmap already points at the Codex plugin. Keep it for T3 only; the evidence for a second model on every PR is weak.
7. **Plan and enforcement (new).** OffenFlow is a private free-plan repo, so GitHub cannot enforce protection or required checks. Choose: upgrade the plan (confirm the exact plan needed on GitHub's pricing page; I did not verify it), or run driver-enforced with Claude deny rules on `gh pr merge` and pushes to `main`/`dev`, accepting that an admin-token shell can bypass both.
8. **Migration holds (new).** Your draft `hold_paths` hold every migration and schema change for a person. I recommend keeping them until the review gate and the QA tenant-isolation rule exist, then relaxing only for additive, reversible migrations. This keeps a legitimate human gate on a high-impact operation, but together with the skip cascade it stalls most of the OffenFlow queue until AD-002 lands.
9. **Review gate lite is not tamper-proof (new).** See 3.4a. It records evidence bound to a SHA; it does not stop a rogue shell.
10. **Assumed unverified:** OffenFlow's earlier run state and why those runs stopped; real `gh` and `claude -p` behaviour under the new states; the exact effect of your config once merged (the dry run has not run); mutation tooling cost on OffenFlow's language; the hold-path hit counts, which are keyword mentions, not confirmed file touches.

## Sources

Anthropic: harness-design-long-running-apps (2026-03-24), effective-harnesses-for-long-running-agents (2025-11-26), building-effective-agents, effective-context-engineering, multi-agent-research-system, demystifying-evals-for-ai-agents (2026-01-09), building-c-compiler, Claude Code docs (headless, hooks, best practices, monitoring). OpenAI: harness-engineering (2026-02-11). Cognition: dont-build-multi-agents, multi-agents-working. Karpathy: github.com/karpathy/autoresearch. Huntley: ghuntley.com/ralph. METR: reward-hacking (2025-06-05), RCT [arXiv 2507.09089](https://arxiv.org/abs/2507.09089). Papers linked inline in section 2.
