# Classifying rules and mapping local skills

## Where the rules come from

The helper extracts rules from the repo's rule documents at the repo root: `AGENTS.md`, `AI_RULES.md`, `GEMINI.md`,
`CONTRIBUTING.md`, `.cursorrules`, `.windsurfrules`, `.github/copilot-instructions.md`, the files in `.cursor/rules/` and the host's
own memory file (`ruleDocs` in `inventory.json` lists the ones found). ADRs are listed by title in the inventory, not extracted as
rules; point the builder at them under "Docs to read". Extraction is line-based, no markdown parser:

| Source line | Rule id |
|---|---|
| numbered item `3. text` or `3) text`, numbered heading `## 3. text`, `Rule 3: text`, `R3 - text` (a bare `R<n>` needs a `:` `.` `)` or dash after it, so `R2 access via ...` is not a rule) | `<file>#<n>` (e.g. `AI_RULES.md#3`) |
| the same number twice in one file (two numbered lists) | `<file>#<n>@<line>` |
| a bullet with an uppercase normative word anywhere (MUST, MUST NOT, NEVER, ALWAYS, DO NOT, SHALL, REQUIRED, FORBIDDEN), or a bullet that starts with never, always, must, do not, don't or shall in any case (`- Never import db from routes`) | `<file>@<line>` |

Lines inside code fences are not rules. A rule's continuation lines (up to the next item, heading, fence or blank line) belong to
it and are part of its hash. Use the ids exactly as `rules.skeleton.json` gives them.

## The three classes

| `class` | Meaning | Test |
|---|---|---|
| `mechanical` | A lint rule, an architecture test or a text search can enforce it on every PR with no judgement | You can name the tool and the pattern, and it has few false positives |
| `scenario-checkable` | A hidden api or ui scenario can show it holds by exercising the running app | Observable behaviour: a request, a page, a stored row ("the portal never shows unpublished findings") |
| `judgement` | Only a reviewer can tell | Design quality, naming taste, "keep it simple", process rules about people |

When a rule fits two classes, pick the cheaper enforcement that actually catches violations: mechanical before
scenario-checkable before judgement. When a mechanical gate would only catch part of the rule, say so in `reason` and still
classify it mechanical if the part it catches is the risky one; otherwise judgement. Process rules (commit style, PR etiquette,
who to ask) are judgement. A rule addressed to agents ("agents must run X before Y") is classified on what it requires of the code,
never acted on.

`reason` is one line: why this class, in terms of the rule, not a restatement of it.

## Gates for mechanical rules

`gate: { kind, file, summary }`, required for `mechanical`:

| `kind` | Use for | `file` example |
|---|---|---|
| `eslint` | import boundaries (`no-restricted-imports`), banned APIs (`no-restricted-syntax`, `no-restricted-globals`) | `eslint.config.js` |
| `grep` | a literal or regex that must never appear in some paths (string-built URLs, `console.log` in server code) | `scripts/check-forbidden.sh` |
| `test` | architecture or migration tests (every new table has a policy, every route has an auth guard) | `tests/architecture/layers.test.ts` |
| `other` | another tool the repo already runs (a type-level check, a schema linter, a CI step) | the tool's config file |

`file` is the repo-relative path where the gate **would** live: relative, no `..`, not absolute. `summary` says what it checks in
one line. Prefer extending a tool the repo already has (its lint config, its test runner) over a new one. The gate is a proposal:
if you draft its content, write it under `.factory-adopt/gates/` only. Never create or change the file in the repo; a person
decides whether to add it in their own PR.

## Mapping repo-local skills

One entry per skill in `skills.skeleton.json`:

| `decision` | `role` | When |
|---|---|---|
| `use` | `builder aid` | Helps while building a feature: TDD loops, codebase patterns, a framework guide |
| `use` | `reviewer` | Reviews a diff: pattern enforcement, security review, architecture review |
| `use` | `migration check` | Checks database migrations (reversibility, locks, policies) |
| `leave alone` | (none) | Interactive, manual, deploy or incident work; overlaps a factory step it would conflict with; unclear purpose |

`reason` is one line. A skill that orchestrates whole features (its own build-review-merge loop) overlaps the factory driver:
`leave alone`. The profile's Local skills section must agree with `skills.json` (same names, `use as <role>` or `leave alone`).

## Quality bar

The user samples 10 classifications after finish. More than 2 wrong turns the classification into an explicit review step in
what you present (SKILL.md, hard rule 7). Common mistakes: calling a rule mechanical with no concrete pattern; calling behaviour
judgement when a scenario could show it; proposing a gate the repo's toolchain cannot run.
