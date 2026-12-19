# Implementation plan from the OffenFlow session feedback

Date: 2026-12-19. Source: [session feedback](2026-12-19-offenflow-session-feedback.md) (findings A1 to B5, backlog AD-010 to AD-016, SI-004, SI-005). Code references below were checked against `main` at `cf9b32f`; anything not checked is marked UNVERIFIED.

## Principles for this plan

- One PR per row of the tables below. Each PR has its own tests and a changelog entry, and can be merged and reverted alone.
- The goal is a run that reaches `merge` on a real laptop without a chat decision per run. So fix what stopped the helper first (Phase 1), then remove the human clock (Phase 2), then measure and learn (Phases 3 and 4).
- Nothing loosens a safeguard silently. Where a change relaxes a gate (advisory local checks, review instead of a person), it is a new config key that is *sensitive* (loosening needs the typed yes the helper already requires for `local_checks`) and defaults to today's behaviour.
- Reuse what exists: `useAccount`, `review.required`, `deliver reviewed`, `deliver retry`, `dead-branch-detector` logic, `si` transcript readers.

## Phase 1: the helper runs on a real machine (AD-010, AD-011)

| PR | Change | Where (checked) | Tests | Acceptance |
|---|---|---|---|---|
| 1.1 | **Never check out the base branch.** `next` branches from `origin/<base>` (`git checkout -b <branch> origin/<base>`) and drops the local fast-forward of the base. `block()` parks on a detached `origin/<base>` instead of `git checkout <base>`. `finish` and `resume` paths use the same rule. | `deliver.mjs:240` (`block`), `:595-596` (`next`); `:628`, `:816`, `:1018` re-check feature branches only | A fixture where the base is checked out in a second worktree: `next`, `block` and `retry` all succeed, and the user's base checkout is never moved | The OffenFlow error (`'dev' is already used by worktree`) cannot occur; no command changes the user's local base branch |
| 1.2 | **Say which `gh` account to use.** When `gh repo view` fails and `github.account` is unset: list `gh auth status` accounts, probe each with `gh api repos/<remote>` using its token, and print `set github.account to "<login>"` (never switch silently). | `deliver.mjs:352-355` (`useAccount`, the `gh repo view` call) | Stub `gh` with two accounts, only one with access | The error names the working account and the exact config key; exit code unchanged |
| 1.3 | **Advisory local checks.** New `local_checks[].mode`: `required` (default) or `advisory`. An advisory check that fails is recorded (`f.local[].advisory = true`) and does not block; the failing check is re-run once on its own first and marked `flaky` if it passes. `advisory` is refused when the run has no CI gate (`no_ci`). Setting it is a sensitive config change. | `deliver.mjs:671-680` (the `built` loop); `lib/config.mjs:272` (schema), sensitive-key list | Required fails block as today; advisory fail passes with a recorded reason; advisory with `no_ci` is refused; loosening needs the typed yes | OffenFlow's "CI is the gate" decision lives in `.product/delivery.json`, not in chat, and survives `reset` |
| 1.4 | **`deliver init --append`** and **`deliver adopt-pr ID --pr N`**. `--append` adds new ready specs to a live queue without `reset`; `adopt-pr` puts a hand-opened PR into the machine at `pr_open` with its real CI and hold state. | `deliver.mjs` init (`:398-435`); state edges in `lib/queue.mjs` / `references/states.md`. UNVERIFIED: exactly where `init` refuses an unfinished run | Append keeps existing feature states; duplicate ids are refused; `adopt-pr` rejects a PR whose head is not the feature branch | Five waves run with zero `reset` calls; a manual PR no longer needs `deliver block` |
| 1.5 | **`deliver preflight`** (read-only report): `gh` accounts, base held by another worktree, dirty tree, `core.hooksPath` and push-hook policy, Claude deny rules that match files the queue will touch, stale worktrees and branches (the `dead-branch-detector` checks), machine load. | New `lib/preflight.mjs`; reads `.claude/settings*.json` (read-only) | Each probe against a fixture repo; report is stable JSON | One report replaces the questions the lead asked mid-run; nothing is changed |

Dependencies: 1.1, 1.2, 1.3 are independent. 1.4 after 1.1. 1.5 last (reuses 1.1 and 1.2 probes).

**Not in this phase, on purpose:** a sanctioned way to bypass a push hook (`core.hooksPath` override). OffenFlow overrode its hook 18 times; whether that is allowed is a project decision, so 1.5 only reports the policy and the helper does not bypass hooks itself.

## Phase 2: remove the human clock (AD-013, AD-012)

| PR | Change | Where | Tests | Acceptance |
|---|---|---|---|---|
| 2.1 | **Policy tiers.** New `hold.mode`: `human` (default, today) or `review`. In `review` mode a `hold_paths` match requires a passing `deliver reviewed` verdict on the head SHA instead of a person, then continues. A new `human_paths` list always needs a person (production deploy, secrets). | `lib/config.mjs`; hold evaluation in `deliver.mjs` (`ciFiles`, `:660-700` area) and `references/review.md`. UNVERIFIED: how `review.required` and the hold check order today | Migration PR with a pass verdict merges; with no verdict it waits; `human_paths` always waits; the factory driver refuses `hold.mode: review` as it does `review.required` | Auth and migration PRs merge on independent review plus CI; production deploy paths still stop |
| 2.2 | **Machine-readable build plan.** Schema `build-plan.json` (order, `serialize_with` for files or resources two features both touch, `shared_resources` such as the next migration number, `prs` for a feature that is two PRs, `hold` class). `deliver init --plan <file>` reads it; unknown keys are refused; a plan never loosens config. | New `lib/buildplan.mjs`, `references/build-plan.md`; `init` | Valid plan orders and serializes; a cycle or an unknown feature id is refused; a plan cannot lower a hold | No "Start Wave N" messages; migration numbers do not collide |
| 2.3 | **Multi-PR features**: a feature with `prs: 2` returns to `queued`-like `building` for PR 2 after PR 1 merges, with the second PR's scope in the brief. | `lib/queue.mjs`, `deliver.mjs` | Two-PR feature merges both in order | FEATURE-008 and 011 shaped runs need no hand steps |

2.2 needs a producer: OffenFlow's local `feature-orchestrator` must emit the plan. That change lives in OffenFlow's repo, so it is a separate prompt for that repo, after 2.2 ships.

## Phase 3: measure, stop re-proving (SI-004, AD-016, AD-014)

| PR | Change | Where | Tests | Acceptance |
|---|---|---|---|---|
| 3.1 | **`si retro`**: the analysis in the feedback report as a command. Read-only; writes a report. Metrics: agent-active share of wall time, human messages that only advanced the loop, helper subcommands used and skipped, bypass events (`hooksPath`, `--no-verify`, hand-run `gh pr create/merge`), repeated error fingerprints, cost per merged PR. | `skill-insights/core/scripts` (reuse `transcripts.mjs`, `runs.mjs`) | Fixture transcripts with known counts | Re-running on the two OffenFlow exports reproduces the report's baselines (9% and 36% active share; 0 of 10 features through `pr`/`ci`/`merge`) |
| 3.2 | **Known-failures registry** `.product/known-failures.json` (test id, evidence commit, first seen, owner, expiry). A listed failure is non-blocking only when it also fails on the base commit; an expired entry fails loudly. | `lib/config.mjs`, CI verdict in `deliver.mjs` | Listed and failing on base: passes; listed but passing on base: warns; expired: blocks | The same flaky test is proven once, not once per PR |
| 3.3 | **Spec drift gate** in feature-intake: at `deliver init`, list files, PRs and identifiers the spec cites that changed since approval; classify an amendment as *factual* (names, numbers; recorded, no re-approval) or *behavioural* (criteria, scope; needs the owner). | `feature-intake` (`fi`), `deliver.mjs` init | Fixture with a moved migration number (factual) and a changed criterion (behavioural) | OffenFlow-style "approve with amendments" churn no longer needs four human gates |

## Phase 4: learn (AD-015, SI-005)

| PR | Change | Notes |
|---|---|---|
| 4.1 | Model and review tier policy in config (builder default, escalate on failed first review or sensitive paths; reviewer depth by diff risk). Measure first-pass review yield per tier first, then move thresholds. | Needs 3.1 numbers. Do not change defaults without them |
| 4.2 | `deliver learn`: write evidence-backed project-fact proposals (`.product/learned.json`) at run end; a person approves them in a normal PR; the next `init` reads them. | Project facts only; never edits skills |
| 4.3 | `si file`: for a fingerprint seen in two or more runs or repos, draft a redacted agent-skills issue; a person files the first ones. | Redaction rules from the audit report; no credentials, no customer data |

## Verification

Each Phase 1 and 2 PR is proven by a fixture repo test, not by an OffenFlow run. After Phase 1, one end-to-end check on a scratch fork of OffenFlow (experiments E4 to E7 and E12 in the audit report): hold a feature by a hold path, merge it by hand, continue; kill the helper mid-run and resume; run a second wave with `--append`.

## Risks

- The helper is 1,248 lines (`deliver.mjs`) plus 17k across the skill; every change needs the heavy delivery and factory shards (`node scripts/run-tests.mjs full`), not only the quick suite.
- 1.3 and 2.1 loosen gates. Both default to today's behaviour and are sensitive keys. A reviewer must read the config handling, not just the happy path.
- 1.1 changes git behaviour the factory driver may also rely on (`factory.mjs` has its own checkouts, UNVERIFIED). Check before merging.
- Nothing here has run against real GitHub; GitHub-facing behaviour is proven only with the stubbed `gh` fixtures.

## Order and decisions needed

Start with **1.1, 1.2, 1.3** (small, independent, fix the exact failures), then 1.4, 1.5, then 2.1.

Decisions: (1) Is `advisory` local checks acceptable as a standing OffenFlow policy (it needs your typed yes the first time)? (2) Should `hold.mode: review` also apply to auth paths, or migrations only? (3) May the plan for `build-plan.json` be written against OffenFlow's `BUILD-ORDER.md` as the first real example?
