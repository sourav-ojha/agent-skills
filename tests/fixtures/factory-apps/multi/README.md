# Multi-service fixture (phase 1c)

Two processes (`api.mjs`, `web.mjs`; web is the entry), Postgres with row-level security (`migrate.mjs`, `seed.mjs`) and a Redis
counter, configured in `.product/delivery.json`. Used by `tests/validation/infra-fixture.test.mjs` (FACTORY_TEST_DOCKER=1) and
`skills/delivery-orchestrator/core/scripts/infra-timing.mjs`.

- `node_modules/` is VENDORED on purpose (pg 8.23.1 and its dependencies, about 750 KB, force-added past `.gitignore`), so no install
  or network step runs during verification. Do not update or reinstall it casually; if it must change, keep it small and commit
  it deliberately.
- There is no `redis` package: node-redis installs at about 16 MB, so `lib/resp.mjs` (a minimal RESP2 client) replaces it.
