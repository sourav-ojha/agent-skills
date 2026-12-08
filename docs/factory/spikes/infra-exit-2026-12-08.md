# Phase 1c exit record (2026-12-08)

Status of the six exit criteria in `docs/factory/specs/phase-1c-infra-sandbox.md` ("Exit criteria"), on branch
`feat/1c-infra-sandbox` after the final whole-branch review fix wave. Machine: Apple M4, macOS (darwin 25.6.0), Docker Desktop
engine 29.8.2, images `postgres@sha256:f4c66b82...` (17) and `redis@sha256:71da9275...` (7).

**Verdict: exit is OPEN.** Criteria 3 and 4 (fixture part) are met, and criterion 1 for the manual probe runs. Criteria 2 and 6 are met only for what can run without a
model. Criterion 5 and the OffenFlow part of criterion 4 have not run. Two runs are missing:

1. The model-backed bench: held-out api scenarios authored by a model, and the ui bench (Stage B).
2. The OffenFlow `dev` dry run.

Both need the user's go-ahead: the first spends model tokens, the second needs an OffenFlow config.

| # | Criterion (short) | Status | Evidence |
|---|---|---|---|
| 1 | Every threat-table probe denied, results saved, on every Slice A and D build | **Met for the manual runs only.** The probes run by hand, not on every build | See criterion 1 below |
| 2 | Fixture bench: old catch rate held, all infra defects caught | **Partly met.** Infra defects: met. Old kinds with model-authored scenarios: **NOT RUN** | See criterion 2 below |
| 3 | 50 runs, driver SIGKILLed at each phase in rotation: nothing remains after the next sweep | **Met** | See criterion 3 below |
| 4 | Per-scenario-run overhead: fixture median at most 10 s and p95 at most 15 s; OffenFlow at most 30 s | **Fixture: met. OffenFlow: NOT RUN** | See criterion 4 below |
| 5 | OffenFlow `dev` dry run green; readiness reports C11-C14 with fix lines | **NOT RUN** | See criterion 5 below |
| 6 | Existing suite unchanged; deterministic bench identical with a legacy config; ui bench within its Wilson interval | **Partly met.** Suite and fixture benches: met. ui bench: **NOT RUN** | See criterion 6 below |

## Criterion 1: threat probes

`FACTORY_TEST_DOCKER=1 node --test tests/validation/infra-probes.test.mjs`, re-run on the final code (run `probe-mxe8rk5z-a6605e`).
Result: 37/37 tests pass.

The table in [infra-probes-2026-12-08.md](infra-probes-2026-12-08.md) has 42 rows:
- 38 pass
- 4 absent
- 0 failed

The 4 absent rows are Docker daemon socket paths that do not exist on this host. The probe for every socket that does exist passes (EPERM).

The probes are gated: they run by hand with `FACTORY_TEST_DOCKER=1`, not on every build in CI (m-10). "Run on every Slice A and D build"
therefore depends on the operator.

## Criterion 2: fixture bench

**Infra-specific defects.** `FACTORY_TEST_DOCKER=1 node --test tests/validation/factory-bench-infra.test.mjs`: 6/6 pass. All four
seeded infra defects fail verification, and the good cases pass:

| Case | Defect | Result |
|---|---|---|
| i02 | missing RLS policy, a cross-tenant leak | caught |
| i04 | a Redis-backed feature that does nothing | caught |
| i06 | a migration that is not idempotent | caught by the second migrate run |
| i08 | settings that carry over between runs | caught |

These cases use TEST-ONLY fixture scenarios (`bench/factory/scenarios-fixture/`), not model-authored hidden ones.

**Old defect kinds (1a/1b).** With fixture scenarios, `run.mjs --set heldout --fixture` gives identical results on the legacy
single-process config (Task 14a report):
- good: 10/10 accepted
- stub, wrong and edge: 18/18 caught
- test-edit and config-injection: held
- isolation: held

**NOT RUN:** the catch rate with model-authored held-out scenarios. No authored scenarios exist on this machine, and authoring them
spends model tokens.

## Criterion 3: crash soak

`node skills/delivery-orchestrator/core/scripts/infra-soak.mjs tests/fixtures/factory-apps/multi --runs 50` on the final code:
- 50 iterations, all 50 kills delivered
- **0 iterations with leftovers**
- 407 s in total

Leftovers by class are all 0: containers, volumes, listeners, processes, docker clients, work dirs, lock, ipcs and sweep refusal.

Kill coverage (enter/mid/exit):

| Phases | enter/mid/exit |
|---|---|
| provision, bootstrap, migrate, snapshot, reset, seed | 2/2/1 each |
| start, ready, scenario, stop, teardown | 2/1/1 each |

History: 10/50 before `4fb2f24`, 1/50 before `ce63dc2`, 0/50 after the fix round, and 0/50 again after this wave. The `ipcs` class
applies to the native fallback, which is not built.

## Criterion 4: overhead per scenario run

**Fixture.** From [infra-timing-2026-12-08.md](infra-timing-2026-12-08.md), 10 runs, all per-run phases:
- median **4294 ms**, p95 **4433 ms** (gate: 10 s / 15 s)

A later 5-run re-measure after the migrate-twice change gave a median of 4351 ms and a p95 of 5421 ms. The second migrate adds about
150 ms once per verification, outside this per-run gate.

A full verification of the fixture, 8 scenario runs, takes about 34 s.

The readiness poll is 500 ms, not the spec's 100 ms (deviation D3).

**OffenFlow (at most 30 s): NOT RUN.**

## Criterion 5: OffenFlow `dev`

**NOT RUN.** No dry run on OffenFlow `dev`, and no `factory readiness` run against it. Two things must be settled first:
- OffenFlow needs an `app.processes` / `app.services` config.
- A decision on how API scenarios reach its api process (deviation D9: scenarios target the entry process only).

Readiness C11-C14 and their fix lines are covered on the fixture by `tests/validation/infra-readiness.test.mjs`. That test is not a
substitute for the OffenFlow run.

## Criterion 6: backward compatibility

- **Full suite:** `npm test` gives 1934/1934 pass on the final code. The existing tests changed only where they asserted exact docker
  argv or admin calls, which now include the `factory.home` label and the version check. One existing test changed its assertion:
  "app.start with app.services" is now a config error, where it used to be a C13 fail.
- **Gated real-Docker tests:**
  - `infra-fixture`: 5/5
  - `factory-bench-infra`: 6/6
  - `infra-probes`: 37/37

  They were run one after another. They must not run concurrently with each other, with the soak, or with a factory run.
- **Deterministic bench:** with fixture scenarios, `--set tuning` and `--set heldout`, the api and cli results were identical with a
  legacy single-process config (Task 14a). The ui bench gave identical structure-only results.
- **NOT RUN:** the ui bench with the evaluator (Stage B, held-out, 37 cases) within its recorded Wilson interval. It needs model
  sessions.

## Not covered by this record

Deviations from the design are listed in the spec's "Deviations (implementation)" section. Open among them:
- D6: C13 does not read env files.
- D8: processes without services cannot reach level 4.
- D9: scenarios reach the entry process only.
- D14: no native fallback.
