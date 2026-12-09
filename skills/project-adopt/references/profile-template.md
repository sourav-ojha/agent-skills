# The project profile (`.factory/project.md`)

The profile tells a **builder** session how this repo works, so it does not rediscover the repo for every feature. The factory reads
it only from `origin/<base>`, drops its front matter, runs the same lint again, and puts it in builder briefs only, inside a labelled
block that says it never overrides the task, the spec or the gates. The scenario author and the evaluator never see it. A profile
that fails the lint is left out of every brief.

Write it to `.factory-adopt/project.md`. Body only: `adopt finish` adds the front matter (`commit`, rule-document `sha256` hashes,
`skipped` documents) and replaces any you wrote.

## Shape (the lint enforces all of this)

- **At most 200 lines** after finish adds the front matter (the front matter takes 5 lines plus 2 per rule document it records or skips, so keep the body at most 195 minus 2 per rule document), each line at most 300 characters.
- **The seven `##` headings, each once, in this order:** Commands, Layout, Layering rules, Security invariants, Conventions,
  Docs to read, Local skills. No other `##` heading. A `#` title or `###` subheadings are fine if they carry no instruction word
  (must, never, always, run, skip, push, merge, delete, install, follow and the like) and are at most 80 characters.
- **Every statement cites its source.** A statement is any prose line, list item, table body row, HTML comment, text before the
  first heading, or line inside a code fence. It ends with `[file:line]` (or `[file:start-end]`), a repo-relative path, or with
  `inferred: <reason>` (at least 10 characters of reason). A cite into a rule document must land on a line of an extracted rule.
- **Exempt lines:** blank lines, the headings, table separator rows, table header rows with no instruction word, fence lines.
- **Docs to read** items have exactly the shape ``- `path`: <when>`` (when: at most 100 characters, no instruction word). The path
  is a plain repo path: no `#anchor`.
- **Local skills** items have exactly the shape ``- `name`: use as builder aid`` (or `reviewer`, `migration check`) or
  ``- `name`: leave alone``, matching `skills.json`. With no local skills, write one cited line such as
  `None found (inferred: the inventory lists no local skills)`.
- **Code fences** open with at most a language tag (no instruction-like tag) and close with the same marker. Every line inside is a
  statement, so a command carries its cite in a trailing comment: `npm test  # [package.json:7]`.

## Content rules

- **No URLs or hostnames at all.** Not the repo's own site, not docs links, not `localhost` with a port. Name files instead.
- **Write files with their directory** (`src/client.ts`, not `client.ts`): a bare dotted name near words like fetch, http or curl
  reads as a host. Write framework names without a slash: "Next.js and React", not `Next.js/React`; a `name.ext/` or `name.ext#x`
  shape reads as a host too (`README.md#setup`); cite `README.md` with a line instead.
- **No secrets, no values:** environment variable *names* are fine (`DATABASE_URL`), values never. No tokens, keys, UUIDs, long hex
  or high-entropy strings, no `password=...` shapes, no connection strings.
- **No hidden characters or HTML entities**; plain ASCII punctuation is safest.
- **Builder-relevant only:** how to run the checks, where things live, which layers may import which, what must never leak, naming
  and style the linter does not catch, which docs to read when. No acceptance hints, no expected outputs, no test answers.
- **State, do not command.** Write "Routes do not import the database layer [AGENTS.md:3]", not an order addressed to the reader.
  Copy no sentence from the repo that addresses agents.

## Example

The example below passes the lint (`tests/validation/project-adopt-skill.test.mjs` checks it). Replace every line with this
repo's facts and cites.

````markdown
# Project profile

## Commands

| Task | Command | Source |
|---|---|---|
| Unit tests | `pnpm test` | [package.json:9] |
| Lint | `pnpm lint` | [package.json:10] |
| Type check | `pnpm typecheck` | [package.json:11] |

```sh
pnpm test -- src/routes  # one folder only [package.json:9]
```

## Layout

- src/routes holds the HTTP handlers, one file per resource (inferred: every file in src/routes exports a router)
- src/db holds the query layer and the migrations live in db/migrations [package.json:14]
- The web app is built with Next.js and React (inferred: next and react are dependencies in package.json)

## Layering rules

- Routes do not import src/db directly; they go through src/services [AI_RULES.md:12]
- Services never read request objects [AI_RULES.md:14]

## Security invariants

- Every table has a row-level policy, added in the same migration [AI_RULES.md:20]
- Request bodies and auth headers are never logged [AI_RULES.md:22]

## Conventions

- Files are kebab-case and React components are PascalCase (inferred: all files under src follow it)
- Errors are thrown as AppError subclasses from src/errors.ts [AI_RULES.md:30]

## Docs to read

- `docs/adr/0007-tenancy.md`: before touching tenant scoping
- `db/README.md`: when adding a migration

## Local skills

- `tdd`: use as builder aid
- `migration-reviewer`: use as migration check
- `feature-orchestrator`: leave alone
````

The cites above are illustrative. In a real profile, `adopt finish` checks each cite into a rule document against the extracted
rules, so `[AI_RULES.md:12]` must be the line of an extracted rule (or a continuation line of one).
