# Infra lifecycle timing (phase 1c, plan Task 10 step 3)

Measured 2026-12-08 with
`node skills/delivery-orchestrator/core/scripts/infra-timing.mjs tests/fixtures/factory-apps/multi --runs 10 --json`
on an Apple M4 (Mac16,12), Docker Desktop engine 29.8.2, images `postgres@sha256:f4c66b82...` (17) and `redis@sha256:71da9275...` (7)
present locally. Load average at the start: 3.66 (a normal desktop, not idle). Fixture: two processes (api, web), Postgres with
row-level security, Redis counter, migrate and seed.

Each run is one full lifecycle: provision both containers, bootstrap (roles, database, ACL), migrate, snapshot the template, then
one scenario run (clone + assertClean, Redis restart, seed, start both processes and wait until every `ready` URL answers), then
stop (processes, then containers). The script runs the processes as plain children, without the sandbox (it measures Docker and
the app, not `sandbox-exec`).

## Results (10 runs, milliseconds)

| Phase | Median | p95 |
|---|---:|---:|
| provision | 1371 | 1500 |
| bootstrap | 172 | 202 |
| migrate | 146 | 154 |
| snapshot | 107 | 132 |
| clone (+ assertClean) | 206 | 219 |
| redis_restart | 450 | 499 |
| seed | 138 | 144 |
| ready (start api + web) | 1052 | 1105 |
| stop | 650 | 705 |
| **total per run** | **4294** | **4433** |

**Gate (spec exit criterion 4): median at most 10 s, p95 at most 15 s per run. Met** (4.3 s / 4.4 s). No phase needed profiling.

## Notes

- The per-scenario-run share (clone, Redis restart, seed, ready, process stop) is about 2.3 s of the 4.3 s; provision, bootstrap,
  migrate and snapshot are paid once per verification.
- `ready` is dominated by `waitReady`'s 500 ms poll interval (`proc.mjs`), paid once per process (api, then web after it). The
  spec's Speed section assumes 100 ms polling; that change alone would save up to about 0.8 s per scenario run. Not changed here.
  **Tracked follow-up (parked):** align the readiness poll with the spec's 100 ms; not part of Task 13.
- With the real sandbox, a full `verifyFeature` of the fixture with 3 api and 1 ui scenario (8 scenario runs, two per scenario)
  took 34.0 s and 33.8 s (two fresh-state verifications in `tests/validation/infra-fixture.test.mjs`), about 4.2 s per scenario
  run including the one-off provision and migrate: the sandbox adds little over the unsandboxed numbers above.
- Every run removed its containers (`docker ps -a --filter label=factory.run` empty afterwards).
