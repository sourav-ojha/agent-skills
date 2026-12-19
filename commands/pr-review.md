---
description: Full PR review against the project's own conventions — findings, test-quality check, over-engineering check, and verdict
argument-hint: "[PR number | URL | blank for current branch] [--repo owner/name]"
allowed-tools: Bash(gh pr view:*), Bash(gh pr diff:*), Bash(gh pr checks:*), Bash(gh issue view:*), Bash(gh auth status:*), Bash(git merge-base:*), Bash(git rev-parse:*), Bash(git status:*), Read, Grep, Glob, Skill, ToolSearch, TaskCreate, TaskUpdate
---

Invoke the `pr-review-orchestrator` skill in its Quick mode and follow it exactly.

Target: $ARGUMENTS

If no target is given, review the PR for the current branch; if the branch has no PR, review the branch diff against its base and say so in the report.

Report in chat only. Do not post to GitHub unless I explicitly ask.
