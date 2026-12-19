# Skill portfolio plan: what moves to agent-skills, what stays, what goes

Date: 2026-12-19. Follows [the OffenFlow session feedback](2026-12-19-offenflow-session-feedback.md). Nothing in OffenFlow was changed to produce this.

## 1. Where OffenFlow's 65 skills come from

`offenFlow-main/skills-lock.json` records the source of every installed skill.

| Source | Count | Notes |
|---|---|---|
| `sourav-ojha/agent-skills` | 24 | Pinned at old commits (`96c5c63`, `650297c`). `delivery-orchestrator` there is 6 commits behind main and lacks #46 to #49. |
| `mattpocock/skills` | 13 | Third party. Not ours to copy into agent-skills. |
| `mattbx/shadcn-skills` | 2 | Third party. |
| Project-owned (not in the lock) | 26 | The only move candidates. |

Reviewer agents (`pr-*-reviewer`, 7 files, 31 KB) are in `~/.claude/agents`, not in any repo, and OffenFlow has no `.claude/agents`.

## 2. Rule for moving

Move a project-owned skill to agent-skills only if it is **generic after removing the project paths** and it **was used** in a real run. An unused skill does not get cheaper by moving it: it adds weight to every project. Where the useful part is a checklist, it moves as a reference inside an existing skill, not as a new skill.

Project-specific rules stay in the project as an *overlay* (a short file the generic skill reads), so the shared skill has no OffenFlow paths.

## 3. The 26 project-owned skills

| Skill(s) | Used in the 2 sessions | Generic? | Decision |
|---|---|---|---|
| 7 `pr-*-reviewer` agents (user level, not a skill) | about 80 runs | Yes | **Move now** into `pr-review-orchestrator` (`adapters/claude-code/agents/` plus `install-agents.mjs`, the pattern `implementer` already uses). Today the orchestrator names agents that exist on one machine only. |
| `migration-reviewer` | 6 | Core is generic (locks, destructive DDL, expand/contract, rollback, backfill); ADR-024 and RLS lines are not | **Move the core** as a reference for `pr-data-compat-reviewer`. OffenFlow keeps a short overlay. |
| `dead-branch-detector` | 0 | Yes | **Fold into AD-010** as the stale worktree and branch sweep. Do not ship as its own skill. |
| `api-contract-checker` | 2 | Idea is generic; paths are not | **Defer.** Move when a second project needs it, with paths from the overlay. |
| `repository-expert` | 2 | The SHA-keyed context cache is generic | **Defer.** Decide with the feature-intake drift gate (AD-014). |
| `feature-orchestrator` and its 10 experts and engines (`gap-analyzer`, `risk-analyzer`, `decision-synthesizer`, `decision-validator`, `product-owner-expert`, `software-architect-expert`, `security-researcher-expert`, `pentester-expert`, `performance-reviewer-expert`, `pattern-enforcer-expert`) | `feature-orchestrator` 1 run; experts never loaded as skills | Shape is generic, content is OffenFlow | **Do not move.** Fold three ideas into feature-intake: validate-against-current-repo mode, machine-readable build plan (AD-012), spec drift gate (AD-014). Then retire the unused experts. |
| `adr-proposal`, `doc-sync-checker` | 0 | Generic with a doc-map config | **Keep local.** Revisit after a second project. |
| `rls-verifier`, `security-reviewer`, `soc2-reviewer`, `pentest-domain`, `pattern-enforcer`, `offenflow-frontend`, `graft` | `rls-verifier` 6, `offenflow-frontend` 11, others 0 | No | **Keep in OffenFlow.** Later, turn the checklists into one overlay file for the generic reviewers. |
| `context-summary`, `phase-runner` | 0 | Overlap with `retro`/`.remember` and with `implementer`/`delivery-orchestrator` | **Remove.** |

Net result: 3 things move (the 7 agents, the migration core, the stale-sweep), 1 pipeline is folded, 2 are removed, the rest stays.

## 4. What to remove or update in OffenFlow, no move needed

| Group | Action |
|---|---|
| `caveman`, `diagnose`, `tdd`, `grill-me`, `grill-with-docs` (mattpocock) | Remove where `implementer`/`systematic-debugging`/plugins already cover them. `tdd` duplicates `test-driven-development`; `diagnose` duplicates `systematic-debugging`. |
| `to-prd`, `to-issues`, `triage`, `setup-matt-pocock-skills`, `write-a-skill`, `zoom-out`, `prototype`, `improve-codebase-architecture` | Unused. Remove unless you use them outside agent runs; `improve-codebase-architecture` is only wrapped by an unused expert. |
| 14 generic skills installed from agent-skills that also exist at user level (`brainstorming`, `executing-plans`, `finishing-a-development-branch`, `receiving-code-review`, `requesting-code-review`, `subagent-driven-development`, `systematic-debugging`, `test-driven-development`, `using-git-worktrees`, `using-superpowers`, `verification-before-completion`, `writing-plans`, `phased-review`, `retro`) | Unused in both sessions. Keep one copy at user level; remove the project copies. |
| `delivery-orchestrator`, `implementer`, `feature-intake`, `product-intelligence`, `skill-insights`, `project-adopt`, `pr-review`, `pr-review-orchestrator`, `autonomous`, `experience-audit` | **Update** to current agent-skills main, do not remove. |

## 5. Order in agent-skills

1. Update OffenFlow to main first (done by the cleanup prompt below). This gives it #46 to #49.
2. Move the 7 reviewer agents with `install-agents.mjs` and a test that the names the orchestrator uses are all shipped.
3. Move the migration core as a reference; keep the OffenFlow overlay.
4. AD-010 including the stale sweep; then the rest of the backlog.

## 6. Prompt to run in the OffenFlow repo

```text
Task: clean up this repo's agent skills and update the ones that come from agent-skills. Plan first, show it, then act only on what I approve. Nothing is deleted or pushed until I say so.

Rules:
- Work on a new branch from `dev` named `chore/skills-cleanup`. Never commit to `dev` or `main`. Do not merge anything.
- Do not touch application code, `.product/`, or `docs/`.
- If a step needs a network install, show me the exact command first.
- Anything you cannot verify, say UNVERIFIED.

Step 1: inventory (read-only)
- Read `skills-lock.json`. For every skill in `.claude/skills` and `.agents/skills`, record: name, source (agent-skills, mattpocock/skills, mattbx/shadcn-skills, or project-owned), whether it is a symlink, and whether the same name also exists in `~/.claude/skills`.
- For each, run `git log --since=60.days --oneline -- <path>` and `grep -rl "<name>" .claude/settings*.json CLAUDE.md AGENTS.md docs` to see whether anything in the repo refers to it. Report refs.

Step 2: update (do not remove)
- Skills from sourav-ojha/agent-skills that are pinned at an old commit: `delivery-orchestrator`, `implementer`, `feature-intake`, `product-intelligence`, `skill-insights`, `project-adopt`, `pr-review`, `pr-review-orchestrator`, `autonomous`, `experience-audit`.
- Show the update command from `docs/installation.md` of sourav-ojha/agent-skills (`npx skills add sourav-ojha/agent-skills --skill <name> -a claude-code`) and the diff size per skill. After I approve, run it and show `git diff --stat`.
- Check `.product/delivery.json` still passes `deliver config` with the updated skill. Report any new or renamed key. Do not change the file.

Step 3: removal plan (list only, no deletion)
Propose each of these as REMOVE / KEEP / UNSURE with the reason and what refers to it:
A. Third-party duplicates: `caveman` (also a plugin), `diagnose` (vs `systematic-debugging`), `tdd` (vs `test-driven-development`), `grill-me`, `grill-with-docs`.
B. Third-party, unused in recent runs: `to-prd`, `to-issues`, `triage`, `setup-matt-pocock-skills`, `write-a-skill`, `zoom-out`, `prototype`, `improve-codebase-architecture`.
C. Generic skills that also exist at user level (`~/.claude/skills`): `brainstorming`, `executing-plans`, `finishing-a-development-branch`, `receiving-code-review`, `requesting-code-review`, `subagent-driven-development`, `systematic-debugging`, `test-driven-development`, `using-git-worktrees`, `using-superpowers`, `verification-before-completion`, `writing-plans`, `phased-review`, `retro`. For each, diff the project copy against the user-level copy and say which is newer.
D. Project-owned and unused: `context-summary`, `phase-runner`.
E. Feature-orchestrator family: `feature-orchestrator` plus `gap-analyzer`, `risk-analyzer`, `decision-synthesizer`, `decision-validator`, `product-owner-expert`, `software-architect-expert`, `security-researcher-expert`, `pentester-expert`, `performance-reviewer-expert`, `pattern-enforcer-expert`. Do NOT remove these yet; only report which are referenced by `feature-orchestrator/SKILL.md` and by `docs/architecture/feature-orchestrator-architecture.md`.
KEEP without question: `offenflow-frontend`, `rls-verifier`, `migration-reviewer`, `api-contract-checker`, `pattern-enforcer`, `security-reviewer`, `soc2-reviewer`, `pentest-domain`, `adr-proposal`, `doc-sync-checker`, `dead-branch-detector`, `graft`, `repository-expert`.

Step 4: act on approved removals only
- For items I approve: remove the skill folder and its `skills-lock.json` entry (prefer the `skills` CLI's remove command if it exists; show it first). Remove dangling symlinks in `.claude/skills`.
- Run the repo's normal checks that cover config (lint/typecheck are enough). Confirm no `CLAUDE.md`, `AGENTS.md`, hook or settings file still names a removed skill.

Step 5: report (short)
1. Table: skill, action taken, evidence.
2. Description characters saved (sum of `description:` length of removed skills).
3. Anything now referenced but missing.
4. Open one PR into `dev` titled `chore: update and prune agent skills`, body = the table. Stop there.
```
