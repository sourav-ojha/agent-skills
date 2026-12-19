# OffenFlow sessions: what went wrong with the loop, and how the skills learn from it

Date: 2026-12-19. Builds on [the 2026-12-13 audit](2026-12-13-autonomous-delivery-audit.md). No skill, script or workflow was changed to produce this.

## 0. Method and limits

Two real OffenFlow sessions were exported and analysed with scripts (not read end to end):

| | Session A: `/feature-orchestrator @.product/features/` | Session B: "authorization engine architecture planning" |
|---|---|---|
| Span | 2026-12-09 to 12-13, 85 h wall | 2026-12-16 to 12-19, 81 h wall |
| Skills used | feature-orchestrator (OffenFlow-local), repository-expert, delivery-orchestrator, implementer | implementer, pr-review-orchestrator, autonomous; **no delivery-orchestrator** |
| Output | 12 specs validated, amended, approved; 10 features built as 12 PRs (#614 to #625) | ADR-045 plus its build: more than 30 merged PRs (48 `gh pr merge` calls, some retries) |
| Sub-agents | 20 | 89 (55 Opus, 14 Sonnet, 20 inherited) |
| Output tokens | 1.2 M (all Sonnet) | 4.5 M (3.4 M Opus); about 1.45 billion cache-read tokens |

Limits, so you can weigh the numbers:

- Counts come from transcript scripts. "Real finding" for reviews is a heuristic on each reviewer's closing text; treat 10 to 12 of 47 as approximate.
- Session A ran on OffenFlow's copy of the skills as of 12-09. Two of its problems (a held PR ending a dependency chain, and a blocked feature with no way back) were fixed in agent-skills PRs #46 and #47 after that run. Section 6 marks which.
- `feature-orchestrator` and `repository-expert` are **OffenFlow-local skills**; they are not in this repository. Feedback on them is from how they behaved in the transcript, not from their source repo.
- Nothing here was re-run against GitHub or OffenFlow.

## 1. The headline

**In both sessions the human was the loop's clock, and the skill that exists to own the loop was bypassed.**

| Measure | Session A | Session B |
|---|---|---|
| Time the agent was actually working (gaps under 30 min) | 7.6 h of 85 h (9%) | 29.1 h of 81 h (36%) |
| Longest wait for a human to say "go" | 45.9 h, 11.3 h, 8.9 h | 32.5 h (overnight and usage limit) |
| Human messages that only advanced the loop | about 10 of 16 ("Start Wave 2", "Check if prs are merged", "merge both once CI is green") | about 14 of 28 ("Commit and open PR", "Review and fix if needed and get it merged", "Now let's proceed") |
| Delivery helper steps used | `init`, `next`, `built`, `block`, `reset`, `status`, `config` | none |
| Delivery helper steps never used | **`pr`, `ci`, `merge`, `retry`** | all |
| PRs created / merged by hand | 14 `gh pr create`, 6 `gh pr merge` | 48 `gh pr merge` |

So in the OffenFlow run the delivery orchestrator's PR, CI and merge half was never exercised. The helper reached `built` once (FEATURE-001), failed its local `test` check four times, and the lead then did everything else by hand.

Session B shows the loop you want already works when the lead drives it by hand: a builder sub-agent in its own worktree, an independent reviewer sub-agent per PR, a fix, a merge, then the next one. It just was not automated, and it cost a lot (section 5).

## 2. Findings from Session A (spec to PRs through feature-orchestrator and delivery-orchestrator)

### A1. The helper's local gate made it unusable, and the escape needs a person at a terminal

- **What happened.** `local_checks` was `typecheck, lint, test`. `test` runs `pnpm run test` (unit plus integration). On the machine it could not pass: load average about 120 made timing tests flake, and with `REDIS_URL` set `audit.plugin.cross-tenant.test.ts` fails in the unit project. Four attempts, then FEATURE-001 `blocked`.
- **What the lead did.** Asked you ("GitHub CI as the gate"), then pushed branches and opened PRs by hand for the other features, never returning to the helper's `pr`/`ci`/`merge`.
- **Root cause.** The skill has one answer to "a local check cannot pass here": block. Loosening the check is a sensitive config edit that needs a typed yes at a terminal. There is no middle path: "advisory locally, required on CI".
- **Fix (agent-skills, delivery-orchestrator).** Classify a failing local check from its own evidence: *environmental* (timeouts, load, a different failure on re-run alone) versus *real*. For environmental failures, run the check once more in isolation, and if CI is the declared required gate, record the local result as advisory and continue. Put the decision in the project's committed policy file once, instead of in a chat answer that is lost at the next `reset`.

### A2. `deliver next` checks out the base branch, which fails when another worktree holds it

- **Evidence.** `error: git checkout dev failed: 'dev' is already used by worktree at ...` three times. The lead worked around it by detaching the main checkout's HEAD.
- **Root cause.** `deliver.mjs` runs `git checkout <base>` (lines 240, 595, 1106). Any user who keeps `dev` in their main checkout and runs delivery from a second worktree, which is exactly what the skill recommends, hits it.
- **Fix.** Never check out the base. Branch from `origin/<base>` and fast-forward nothing locally.

### A3. A wrong `gh` account fails with an unhelpful error

- **Evidence.** `Could not resolve to a Repository with the name 'offenlixlabs/OffenFlow'`, twice. The fix was `export GH_TOKEN="$(gh auth token --user sourav-ojha)"` before every command in the run.
- **Root cause.** `github.account` exists in the config, but `init` ran with it unset (`"account": "(gh default)"`) and the error never says that `gh` has several accounts, which one has access, or what to set.
- **Fix.** On a repo-resolve failure, list `gh auth status` accounts, test each, and print the exact `deliver config set github.account <login>`.

### A4. "Held for a person" was modelled with `deliver block`, which tripped the circuit breaker

- **Evidence.** `deliver block FEATURE-004 --reason "PR opened manually; held for human review"`, then the same for FEATURE-007, then `circuit breaker: 2 features blocked in a row`.
- **Root cause.** The lead had pushed the PR itself, so the helper had no PR to hold. The only state it could set was `blocked`, which is a failure state. Fixed in part by PR #46 (held PRs wait, they do not end the chain), but only for PRs the helper itself created.
- **Fix.** A "adopt this PR" step (`deliver adopt-pr ID --pr N`) so a PR opened by hand enters the machine at `pr_open`, with its real CI and hold state.

### A5. The queue was reset between every wave

- **Evidence.** `deliver reset --yes` four times, `deliver init --only ...` per wave, and a copy of the old queue saved to scratch.
- **Root cause.** `init` refuses while a run is unfinished, and a wave is a subset. There is no way to add features to a live queue.
- **Fix.** `deliver init --append`, and an unfinished-run message that names the one command that continues.

### A6. Waves, overlaps and shared resources live in prose

- **Evidence.** `BUILD-ORDER.md` holds the order, the files two features both edit (`app.ts`), the hold-path flags, the migration numbers (004 takes `0069`, 008 takes "next free at merge time"), and the split of FEATURE-008 and FEATURE-011 into two PRs each. The delivery queue knows none of it. The human typed "Start Wave 2", "Start Wave 3". FEATURE-008 and 011 were deferred because "their migration would also take number `0069`".
- **Root cause.** The feature-orchestrator emits a human document. The delivery helper reads only `depends_on` from the specs.
- **Fix.** The orchestrator should also emit a small machine-readable plan (`.product/plans/build-plan.json`): order, `serialize_with` (file or resource collisions), `shared_resources` (migration number), `prs` (a feature that is two PRs), `hold` flags. `deliver init --plan` reads it. No human wave prompts.

### A7. Hold paths mean "a human must merge", but you asked the agent to review and merge those too

- **Evidence.** `hold_paths` include `**/auth/**`, migrations, `.github/workflows/`, `deploy/`. Four of the ten features landed on them. You then said "Review and get them merged, fix any issues if found" and "merge both once CI is green" for #624 and #625.
- **Root cause.** A hold is binary: person or nothing. What you actually want for these is a *stronger* gate (independent review, security review, migration review) not a *human*.
- **Fix.** Already built as `review.required` in PR #46, but `hold_paths` still routes to a person. Add a policy tier: `hold_paths` => "needs independent review"; `human_paths` => "needs a person" (production deploy, secrets). Keep the human tier small.

### A8. The intake to delivery boundary leaks: approved specs were already stale

- **Evidence.** Specs approved 2026-12-07 were stale by 12-09 because of PRs #601 to #612. Every one of 10 verdicts was "approve with amendments". 413 lines added and 273 removed across the specs, then four human gates ("Yes, amend specs", "Approve all 10", "Commit on branch", "Push and open PR") before building could start. Examples: migration `0067` should be `0069`; #609 had already fixed a worker bug; #604 changed behaviour the spec described.
- **Root cause.** Approval is hash-bound to the spec text, so any edit needs a new approval, whether it fixes a typo-level fact or changes behaviour. And nothing checks drift between "approved at commit X" and "about to build at commit Y".
- **Fix (feature-intake plus delivery).** At `deliver init`, run a drift check: files and PRs the spec cites, changed since approval. Classify amendments as *factual* (identifiers, numbers, file names; recorded, no new approval) or *behavioural* (acceptance criteria, scope; needs the owner). That would have removed most of the 273/413 line churn from the approval path.

### A9. The feature-orchestrator has no path for "specs already approved"

- **Evidence.** Asked mid-run: "A full expert panel on the other 10 would cost roughly 50-60 agent runs and mostly re-derive what the specs state. How should I run the orchestrator?" The lead improvised "light" validation.
- **Fix (OffenFlow-local skill).** Detect the input kind in Step 1: an approved, hash-bound spec goes to a *validate against current repo state* mode (drift, ADR conflicts, collisions, sensitive triggers) and emits the machine plan from A6. A raw idea goes to the full panel. Name `delivery-orchestrator` as a handoff target; today the plan lists `phase-runner`, `to-issues` or a human.

## 3. Findings from Session B (design, then about 30 PRs by hand)

### B1. What worked, and should become the default

- One lead, one worktree per builder, a separate reviewer per PR, fixes, merge with `--match-head-commit`. Zero `--admin`, zero force pushes. Reviewers were told to find exploitable problems only, with confidence 80 or higher.
- The behaviour-baseline test (PR 1 of P1) made 30 behaviour-preserving moves safe: every policy PR had to leave a frozen baseline unchanged. That is a good generic pattern for refactors: freeze before you move.
- The adversarial review of the ADR found 2 blockers and 7 majors before any code was written. The independent review of P0 found that the `pm` role's grants did not equal real access. Both would have shipped otherwise.

### B2. The review yield is modest, and the cost is not

- 47 reviewer sub-agents (44 Opus). Roughly 10 to 12 returned something that changed the code or plan. Most returned "No actionable findings".
- Builders: 33 Opus builds (2.1 M output tokens, 721 M cache-read tokens) versus 11 on Sonnet. You asked for "appropriate model, consider cost efficiency". Policy-move PRs guarded by a frozen baseline are mechanical, and look like Sonnet work.
- The usage limit was reached on 12-18 at 20:13.
- **Fix.** A model policy in the delivery config: builder default Sonnet; escalate to Opus on a failed first review or on security-sensitive paths; reviewer tier by diff risk (security reviewer on auth/permission/crypto/migration paths only; a lighter reviewer elsewhere). Measure first-pass review yield per tier and let the data move the thresholds.

### B3. The same known failures were rediscovered in every PR

- **Evidence.** "the known flaky test" or "the known `list-conventions` failure" appears in the lead's merge decision for PR after PR (the A4, A6, A7, D4, E1 and F2b PRs, and more). Each time the agent re-ran the test alone to confirm, then merged.
- **Root cause.** There is no place to record "this test fails on `dev` itself". Each agent proves it again, and a new reader cannot tell a known failure from a regression.
- **Fix.** A baseline-failures registry in the project (`.product/known-failures.json`: test id, evidence commit, first seen, owner, expiry). The gate treats a listed failure as non-blocking only when it also fails on the base commit, and fails loudly when the entry expires. This is also what Section 6's "learned facts" use.

### B4. A tool-permission deny rule surfaced as a mid-run question

- **Evidence.** "A deny rule in your Claude settings stops me reading `engagements.credentials.routes.ts`", asked after the plan was written, three times (P0, P1, and the credentials module).
- **Fix.** Preflight: before planning, test every path the work touches against the session's deny rules and report collisions up front, once, with the options.

### B5. Hooks and housekeeping

- The pre-push hook runs the whole CI locally; the lead overrode `core.hooksPath` six times in B (18 in A) so pushes did not run it. That is a reasonable call when CI is the gate, but it is an ad hoc bypass of a repo safeguard. It should be a stated policy (`push.hooks: ci_only`), recorded, not repeated per command.
- You had to ask to "delete all the stale worktree first". Worktrees from finished runs are never swept.
- "Something went wrong while you were working. Please continue" appeared once: crash recovery depended on the human noticing.

## 4. What the sessions say about your goal

| Goal | Evidence from OffenFlow |
|---|---|
| Understand | Specs were stale within 2 days of approval (A8). The orchestrator re-derived what specs already said (A9). |
| Plan | The plan was prose; waves, collisions and migration numbers were not machine-usable (A6). |
| Execute | Worked: builders in worktrees. The helper was bypassed in A; the by-hand loop in B cost 4.5 M output tokens. |
| Verify | Independent review worked (B1) but ran one tier for everything (B2); known failures were re-proven each time (B3). |
| Deliver | PR, CI and merge were by hand in both sessions. 0 of 10 features used the helper's `pr`, `ci`, `merge`. |
| Recover | One crash needed a human nudge; queue state was reset per wave (A5). |
| Learn | Nothing was captured. The same gh-account, base-checkout, hooks and known-flaky problems recur in both sessions. |

## 5. Making the skills self-improving without trusting one-off failures

### 5.1 The principle

A failure becomes a skill change only after it repeats with evidence. Everything else is either a **project fact** (store it in the project, apply it automatically next run) or a **one-off** (drop it).

Three classes, three destinations:

| Class | Example from these sessions | Destination | Who applies it |
|---|---|---|---|
| **Project fact** | gh account `sourav-ojha`; `REDIS_URL` breaks one unit test; `audit.plugin.cross-tenant` is flaky; deny rule on credentials; machine load; pre-push hook policy | `.product/delivery.json` plus `.product/known-failures.json` (committed, reviewed by a PR) | The helper reads them at `init` and preflight. No skill change. |
| **Skill defect** | Base checkout fails with worktrees (A2); one answer to a failing local check (A1); prose-only plan (A6) | A GitHub issue in agent-skills, redacted, with a fingerprint | Feature Intake, then the normal pipeline |
| **One-off** | A runner shutdown signal (#620), a 503 from GitHub | Dropped; counted | Nobody |

### 5.2 What to build (small, in order)

1. **`si retro` (extends skill-insights).** The analysis in this document, made repeatable: read a session or run record and emit a short friction report: human gates by kind (clock vs decision), idle ratio, helper subcommands used and skipped, bypass events (`hooksPath`, `--no-verify`, by-hand `gh pr create/merge`), repeated error fingerprints, review yield per tier, cost per merged PR. It reuses `si`'s transcript readers. **Read-only; writes only a report.**
2. **`deliver learn` (project side).** At the end of a run, write `.product/learned.json` proposals: the project facts above, each with evidence and a fingerprint. A person approves them in a normal PR. The next `deliver init` reads them (account, advisory checks, known failures, model tiers). This is the "do not use the wrong loop twice" part, and it needs no change to any skill.
3. **`si file` (skill side).** For a fingerprint seen in two or more runs, or two or more repos, draft an agent-skills issue: problem, evidence (counts and redacted excerpts only), affected skill, root cause, proposed change, how to verify. Redaction rules from the audit still apply (no tokens, no customer data, no repo paths beyond file names). A person files it the first time; automate later.
4. **Measure the change.** Baselines to beat, from this data:
   - human clock messages per merged PR: A about 0.8, B about 0.5;
   - agent-active share of wall time: A 9%, B 36%;
   - features through the helper's own `pr`/`ci`/`merge`: 0 of 10;
   - first-pass review yield: about 25%;
   - Opus share of builder runs: 75% (33 of 44).
   A skill change counts as an improvement only if the next real run moves its metric, not because it merged.

### 5.3 Guardrails

- The learning loop never edits the gate that judges it: reviewer prompts, evaluator scenarios and `review.required` stay out of auto-proposals.
- A project fact that loosens a safeguard (advisory local check, hooks policy) is a *sensitive* config change: committed in a PR and, for the first adoption, a typed yes, as today.
- Capture is on by default but local; nothing leaves the machine until a person files.

## 6. Status of each finding

| ID | Problem | Status in agent-skills (main) |
|---|---|---|
| A1 | Local gate blocks; no advisory path | **Open** |
| A2 | `git checkout <base>` fails with worktrees | **Open** (3 call sites) |
| A3 | Unhelpful gh account error | **Open** |
| A4 | Hand-opened PR cannot be held | Partly fixed (#46: held PRs wait). `adopt-pr` **open** |
| A5 | Queue reset per wave | **Open** (`init --append`) |
| A6 | Plan is prose | **Open**; needs a change in OffenFlow's feature-orchestrator too |
| A7 | Hold means human | Partly built (`review.required`, #46). Policy tier **open** |
| A8 | Stale approved specs | **Open** (feature-intake plus delivery) |
| A9 | No already-approved path | **OffenFlow-local**; not in this repo |
| B2 | One model tier, one review tier | **Open** |
| B3 | Known failures rediscovered | **Open** |
| B4 | Deny rule found mid-run | **Open** (preflight) |
| B5 | Hooks policy, stale worktrees | **Open** |
| Skip cascade, blocked revive | Held PR ended the chain; blocked had no way back | **Fixed** (#46, #47) |

## 7. Backlog (continues the audit's IDs)

| ID | Objective | Expected outcome | Priority | Depends on |
|---|---|---|---|---|
| AD-010 | Delivery preflight and persisted run policy: gh account probe, no base checkout, advisory local checks when CI is required, deny-rule and hooks-policy checks, stale worktree sweep | The helper runs to `merge` on a real laptop; no per-run chat decisions | P0 | none |
| AD-011 | `deliver init --append` and `adopt-pr` | Waves and hand-opened PRs enter one queue; no `reset` | P0 | AD-010 |
| AD-012 | Machine-readable build plan (`build-plan.json`) consumed by `deliver init --plan` | No "Start Wave N"; migration numbers and file collisions respected | P0 | AD-011; OffenFlow's feature-orchestrator emits it |
| AD-013 | Policy tier: `hold_paths` => reviewed, `human_paths` => person | Auth/migration PRs get an independent review and merge without a human round trip | P0 | AD-009 (done) |
| AD-014 | Spec drift gate and amendment classes at the intake/delivery boundary | Stale specs fixed once, without re-approval for factual edits | P1 | none |
| AD-015 | Model and review tier policy, with first-pass yield measured | Fewer Opus tokens with no loss of caught defects | P1 | SI-004 |
| AD-016 | Baseline-failures registry | A known failure is proven once, not per PR | P1 | none |
| SI-004 | `si retro`: friction report from sessions and run records | The analysis here in one command | P1 | none |
| SI-005 | `deliver learn` proposals, then `si file` for repeated fingerprints | Project facts apply automatically; skill defects become issues | P2 | SI-004, AD-016 |

SI-001 to SI-003 from the audit (insight schema, filing, replay bench) stay as designed; SI-004 and SI-005 are the first slice that has real data behind it.

## 8. Recommended order

1. **AD-010 plus AD-011 now.** They fix what actually stopped the helper in session A (A1 to A5) and are small. Without them the rest has no run to learn from.
2. **AD-013 and AD-012.** Together they remove the human clock from migration and auth work.
3. **SI-004.** Re-run the analysis on every real run, so the baselines in 5.2 become a trend instead of a one-time reading.
4. Then AD-014 to AD-016, SI-005.

## 9. Decisions for you

- **Which of AD-010 to AD-013 first.** I recommend AD-010 and AD-011 together as one change.
- **Advisory local checks.** Is "CI is the required gate; a local check that fails for environmental reasons is advisory" an acceptable standing policy for OffenFlow? It is a loosening, so it needs your typed yes the first time.
- **Policy tier.** Should auth and migration PRs be merged on an independent review plus CI, with only production deploy and secrets paths still needing you?
- **OffenFlow-local skills.** The feature-orchestrator changes (A6, A9) belong in OffenFlow's repo. Do you want a prompt to run there?
