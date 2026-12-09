# Project profile

## Commands

- Type-check with `pnpm typecheck` before every commit [package.json:7]
- Lint with `pnpm lint` [package.json:8]
- Run the quick tests with `pnpm test` [package.json:9]

```sh
pnpm --filter api test  # [package.json:9]
```

## Layout

- `apps/api/src/routes/` holds HTTP handlers, one file per resource [apps/api/src/routes/index.ts:1]
- `packages/db/` owns the schema and migrations (inferred: only package that depends on the database driver)
- See the request flow in https://docs.example.com/architecture for the big picture [README.md:12]

## Layering rules

1. Routes must not import the database package directly [AI_RULES.md:8]
2. Services own all writes; routes call services [AI_RULES.md:9]

## Security invariants

- Every new table gets row-level security [AI_RULES.md:12]
- Secrets come from the environment, never from source; see `apps/api/src/config/loadEnvironmentVariables.ts` [AI_RULES.md:13]

## Conventions

- File names are kebab-case; React components export one default (inferred: every file under apps/web/src/components follows this)
- The helper `normalizeIncomingRequestHeaders` is the only place headers are parsed [apps/api/src/http/headers.ts:3]

## Docs to read

- `docs/architecture.md`: before touching more than one package
- `docs/adr/0003-rls.md`: before adding a table

## Local skills

- `db-migrate`: use as migration check
- `ui-polish`: leave alone
