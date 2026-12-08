# Project Adopt on Claude Code

## Install the skill (with delivery-orchestrator)
```bash
npx skills add <repo-or-path> --skill project-adopt --skill delivery-orchestrator          # project
npx skills add <repo-or-path> --skill project-adopt --skill delivery-orchestrator -g       # global
```
Or copy `skills/project-adopt` and `skills/delivery-orchestrator` to `.claude/skills/` (project) or `~/.claude/skills/` (global).
project-adopt has no helper of its own: it runs `delivery-orchestrator/core/scripts/adopt.mjs`, so both must be installed in the
same skills folder. No native agents and no extra configuration: the skill runs in the main session.

## Use
`/project-adopt`, `/project-adopt ../shop-api --repo acme/shop-api`, or in plain words: "adopt this repo for the factory",
"onboard this repo onto delivery-orchestrator", "draft the delivery config and project profile". The agent runs `adopt`, reads the
rule documents (`CLAUDE.md`, `AGENTS.md`, `AI_RULES.md` and the others the inventory lists) and the repo-local skills under
`.claude/skills/`, writes `rules.json`, `skills.json` and `project.md` in `.factory-adopt/`, runs `adopt finish`, asks you to check
a sample of 10 rule classifications, and shows you the report. It stops there: you run the accept commands.

Refresh later with "check the project profile for drift" (`adopt <repo> --check`).

## Tips
- Commit the rule documents first and finish on a pushed commit: finish hashes the committed copies and records `HEAD`.
- Keep `.factory-adopt/` out of git (`.git/info/exclude`); adopt refuses to run when it is tracked.
- `.claude/**` and `.factory/**` are hold paths for the factory: a feature PR that edits a local skill or the profile waits for you.
- Repo-local skills are advisory. Builder sessions start with restricted setting sources and may not load them.
- Other hosts: the skill is agent-neutral (`SKILL.md` plus delivery-orchestrator's Node helper); no other host adapter is written yet.

## Where the helper lives
`adopt` is `node <skills folder>/delivery-orchestrator/core/scripts/adopt.mjs` (project: `<project>/.claude/skills`, global:
`~/.claude/skills`). It is not copied into your project. Update both skills with `npx skills update`.
