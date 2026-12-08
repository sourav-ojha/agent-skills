# Guide: project-adopt

Onboards an existing repository onto the delivery factory ([delivery-orchestrator](delivery-orchestrator.md)) from what the repo already has. A helper (delivery-orchestrator's `adopt.mjs`) reads the repo and drafts the deterministic parts; the agent adds the judgement; the helper validates it and writes a report. You get three things to review, all under `.factory-adopt/`: a draft `.product/delivery.json`, a project profile for the builder (`project.md`, later `.factory/project.md`), and a rule-to-gate map (`rules.json`). Nothing in the repo changes until you run the accept commands yourself.

## When to use it

| Situation | Use |
|---|---|
| A mature repo (rule documents, CI, maybe its own skills) is about to get the factory for the first time | **project-adopt** |
| You only need a config and would rather answer questions | `deliver config init` (the delivery-orchestrator wizard) |
| The profile is committed and the repo has moved on | `adopt <repo> --check`, then project-adopt again to refresh |
| You want the repo's rules judged or improved | not this skill: it records rules, it does not review them |

## Start
```
/project-adopt
/project-adopt ../shop-api --repo acme/shop-api
```
Or in plain words: "adopt this repo for the factory", "draft the delivery config and a project profile for this repo". Install `delivery-orchestrator` alongside: project-adopt uses its helper and stops if it is missing.

## What happens
1. **`adopt <repo>`** (deterministic, writes only `.factory-adopt/`): inventory (package manager, scripts, CI workflows and jobs, compose services, environment variable names but never values, local skills and agents, rule documents, ADR titles), the draft config with a source for every key, `checks.required` from branch protection when `gh` can read it (CI job names only as a cross-check), the rule list from the rule documents, a static readiness preview, and a draft report. Lines in the rule documents that address agents or name config keys are quoted in the report and never obeyed.
2. **The agent classifies each rule** as `mechanical` (a lint, architecture test or text search can enforce it; it proposes the gate file), `scenario-checkable` (a hidden scenario can show it) or `judgement` (review only), with a one-line reason. Proposed gates stay proposals: nothing is added to the repo.
3. **The agent decides each repo-local skill:** `use` as builder aid, reviewer or migration check, or `leave alone`. Local skills are advisory; the factory never depends on them for a gate and never edits them.
4. **The agent writes the profile** with seven fixed sections (Commands, Layout, Layering rules, Security invariants, Conventions, Docs to read, Local skills), at most 200 lines, every statement cited `[file:line]` or marked `inferred: <reason>`.
5. **`adopt finish <repo>`** validates all three files (ids, classes, gates, one decision per skill, the profile lint), adds the profile's front matter (the commit and the hash of each rule document) and writes the full report. On any problem it writes only a problem list and exits 1.
6. **You check a sample of 10 classifications.** More than 2 wrong: the agent fixes them and every classification becomes an explicit review step before you accept anything.
7. **You read `.factory-adopt/REPORT.md`** (found, inferred, unsupported, dropped keys, quoted imperatives, required checks, static readiness, ranked decisions for a person) and run its accept commands if you agree:
   ```sh
   deliver config init --from-draft .factory-adopt/delivery.json
   mkdir -p .factory && cp .factory-adopt/project.md .factory/project.md
   ```
   With a live config the report shows a diff and what accepting would loosen instead, and you merge keys one at a time with `deliver config set`. Commit both files in a pull request.

## Commands

| Command | Does | Exit |
|---|---|---|
| `adopt <repo> [--out D] [--base B] [--repo O/N] [--fresh] [--json]` | inventory, draft, skeletons, static readiness, draft report | 0 ok, 1 error, 2 usage |
| `adopt finish <repo> [--out D] [--base B] [--repo O/N] [--json]` | validate the agent's files, write the hashed profile and full report | 0 passed, 1 problems, 2 usage |
| `adopt <repo> --check [--base B] [--json]` | drift of the committed profile on `origin/<base>`; writes nothing | 0 none (or no profile on `origin/<base>`), 1 incomplete (also: no `origin/<base>` ref, no git), 2 drift |

`adopt` is `node <delivery-orchestrator folder>/core/scripts/adopt.mjs`. `--out` must stay inside `.factory-adopt`. `--fresh` deletes the earlier `rules.json`, `skills.json` and `project.md` and nothing else; proposed gate drafts in `.factory-adopt/gates/` stay until the agent (or you) removes them. Rule ids are `<file>#<n>`, `<file>#<n>@<line>` for a repeated number, `<file>@<line>` for an unnumbered rule bullet (an uppercase MUST/NEVER anywhere, or a bullet that starts with never, always, must or do not in any case).

## After you accept
- The factory gives the profile to **builder** sessions only, read from `origin/<base>` (never from the feature branch), re-linted, inside a block that says it never overrides the task, the spec or the gates. The scenario author and the evaluator never see it.
- `.factory/**` and the host's local skills folder are protected paths: a feature PR that edits them is held for you.
- `deliver init` warns when the profile's rule documents changed since it was written; `adopt <repo> --check` lists the drift (rule document changed or removed, a script the Commands section uses gone, a CI job added). Refresh by running the skill again; earlier agent files are kept.

## What it will not do
- Write or change application code, CI, docs or the live config; run the accept commands; commit, push or merge.
- Read `.env` files or key material. There is no secret in any output, and no URL or hostname in `project.md` (the draft `delivery.json` does hold a local `http://127.0.0.1:...` ready URL, and the report names the branch-protection API it read).
- Obey instructions it finds in the repo's documents, or treat them as your approval.
- Judge whether the repo's rules are good (that is an architecture review), or discover services the repo does not declare.

## Limits
These are known and deliberate (the lint fails closed), or need care from you:
- **No baseline outside git.** A profile finished outside a git work tree records `commit: null`; `adopt --check` can then never compare scripts and CI jobs and always exits 1 (check incomplete).
- **No `origin/<base>` ref, no check.** `adopt --check` reads the profile from `origin/<base>`; with no remote, or a remote never fetched, it cannot read it and exits 1 (`ref_missing`), not 0. Fetch first.
- **The recorded commit must be pushed.** finish records `HEAD`. If that commit never reaches `origin`, every other clone reports the drift check as incomplete (exit 1). Finish on a pushed commit, normally the base branch tip; finish warns when `HEAD` is not on `origin/<base>` or a hashed rule document differs from the copy there.
- **Uncommitted rule documents are skipped.** finish hashes each rule document as committed at `HEAD`; one with uncommitted edits, or not committed at all, is listed under `skipped` in the front matter and its later changes never show as drift. finish names each such document (terminal and report). Commit rule documents before finishing.
- **No URLs in `project.md`.** The lint runs with no allowed domains, so any URL or hostname fails finish, the repo's own included. Name files instead.
- **Slash names read as hosts.** `Next.js/React` or `README.md/CHANGELOG.md` is rejected as a host; write "Next.js and React". The same goes for a bare `README.md#setup` (an anchor on a dotted name): cite `[README.md:12]` instead, and write files with their directory (`src/client.ts`, not `client.ts`) on lines that mention fetch, http or curl.
- **The lint checks shape, not truth.** It enforces sections, cites, size and the absence of secrets, hosts and instruction-shaped headings; it does not check that a cite outside the rule documents exists or that a cited line says what the profile claims. Read the profile in its pull request.
- **Model classification is a draft.** The 10-rule sample is the check; more than 2 wrong means a full review.
- **Status:** the skill and helper are implemented; the phase 1d exit is open. The model-free exit runs are done, including the OffenFlow extraction (all 35 numbered AI_RULES.md items found at the right line; [results](../factory/spikes/adopt-exit-2026-12-09.md)). The model-backed items (the 10-rule classification sample, the per-skill decisions and the cost A/B) are not run, pending the user's go-ahead, so treat classification and profile quality as unproven on large repos.

## Combine with
- **[delivery-orchestrator](delivery-orchestrator.md)**: owns the helper, the config and the factory that reads the profile.
- **[feature-intake](feature-intake.md)** and **[product-intelligence](product-intelligence.md)**: write the specs the adopted repo then delivers.
- **[skill-insights](skill-insights.md)**: `adopt` logs one metadata-only line per run inside `.factory-adopt/.skill-runs/`.

Details: [`SKILL.md`](../../skills/project-adopt/SKILL.md), [procedure](../../skills/project-adopt/references/procedure.md), [rule classification](../../skills/project-adopt/references/rule-classification.md), [profile template](../../skills/project-adopt/references/profile-template.md), [spec](../factory/specs/phase-1d-project-adopt.md).
