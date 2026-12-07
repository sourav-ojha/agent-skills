# Infra Sandbox (Factory Phase 1c) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the factory verify features of a multi-process app backed by per-run Postgres and Redis (Docker containers started by the driver), with the same trust model as phases 1a and 1b.

**Architecture:**
- A new `lib/services.mjs` provisions Postgres and Redis containers from images pinned by digest in the BASE config. Only the driver calls `docker`; builder code reaches the published loopback ports and nothing else.
- `verifyFeature` gains a normalised plan with `processes[]` (legacy `app.start` becomes one process named `app`), a provision phase, a migrate phase, a per-scenario-run reset (database re-cloned from a protected template, Redis container restarted), and ordered start and stop of processes.
- The sandbox gets multi-port network forms (`localhostPorts`, `connectPorts`) and explicit Docker-socket denies. Per-process env and connect lists enforce least privilege.
- Faults are classified: only driver-side service faults hold a feature; builder-phase failures stay `blocked`/`fail`.

**Tech Stack:** Node >=22 ESM, zero dependencies in skill code, `node --test`, macOS `sandbox-exec`, Docker Desktop CLI, the seams pattern (a fake `docker` function in unit tests; real-Docker probes gated by `FACTORY_TEST_DOCKER=1`).

**Spec:** `docs/factory/specs/phase-1c-infra-sandbox.md`, revision 3 (threats T1 to T8, rulings, exit criteria 1 to 6). Slice E (native fallback provider) is a separate plan.

## Global Constraints

- Config path is `.product/delivery.json`; the plan comes from the BASE ref only, never the PR head. Unknown config keys are rejected (`config.mjs:62`), so every new key goes into `configschema.mjs` first.
- Images by digest only (`name@sha256:<64 hex>`); a tag-only reference is a config error. The builder never names an image, a flag, a mount or a compose file.
- Fixed container flags: `--cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --read-only`, tmpfs for data and `/tmp`, `--label factory.run=<runId>`, `-p 127.0.0.1::<port>`, memory and cpu caps. No volumes, no host network, no `--privileged`.
- Builder-reachable DB roles are non-superuser only (`owner`, `app`); the superuser password never appears in any env a builder phase receives. The template database has `datallowconn=false` and `REVOKE CONNECT ... FROM PUBLIC`.
- Placeholders emit `127.0.0.1`, never `localhost`. Both loopbacks are checked on every run port.
- Infra detail never reaches the symptom brief (T7). No `InfraFault` for a builder-phase failure.
- Per-scenario-run overhead gate: median at most 10 s, p95 at most 15 s on the fixture; at most 30 s on OffenFlow.
- Existing suite stays green with a legacy single-process config (exit criterion 6). Tests: `npm run test:quick` while working, `npm test` at the end.

## Review Focus

- A process readiness timeout or a migrate failure must be `blocked`, not a hold (a stub that never answers `/health` must not turn a fail into a hold).
- Redis state that survives `FLUSHALL` (functions, script cache) must not carry between scenario runs.
- A role setting (`ALTER ROLE app SET x`) written in run N must not exist in run N+1.
- A SIGKILL of the driver at each phase must leave no labeled container, volume or listener after the next startup sweep.
- A config with both `app.start` and `app.processes` is an error; `{{` and `}}` escape literal braces; `{port}` outside a process is an error.

---

## Slices

| Slice | Tasks | Exit |
|---|---|---|
| **A** services and sandbox | 1 to 6 | the T1 to T5 probes pass against real Docker on the fixture |
| **B** multi-process | 7 to 9 | a two-process fixture app verifies end to end |
| **C** speed and gates | 10 to 12 | template clone, readiness C11 to C14, G7, fault classes |
| **D** benchmark | 13 to 14 | exit criteria 2 to 6 measured; OffenFlow dry run |

Tasks run in order. Tasks 1 and 2 touch no verify code and can be built first.

---

### Task 1: Config schema for services, migrate and processes

**Files:**
- Modify: `skills/delivery-orchestrator/core/scripts/lib/configschema.mjs` (add entries), `config.mjs` (`parseConfig`, defaults)
- Create: `skills/delivery-orchestrator/core/scripts/lib/placeholders.mjs`
- Test: `tests/validation/infra-config.test.mjs`

**Interfaces:**
- Produces: `parseConfig` accepts `app.services.{postgres,redis}: { image: string (digest form), version: string, extensions?: string[] }`, `app.migrate: { argv: string[], env?: Record<string,string> }`, `app.seed` as either the existing argv array or `{ argv, env }`, `app.processes: [{ name, start: string[], ready: {url|log_pattern, timeout_s?}, env?, depends_on?: string[], connects?: string[], entry?: boolean }]`.
- Produces: `resolvePlaceholders(template: string, ctx: { port?: number, process?: Record<string,{url:string}>, postgres?: {owner_url,app_url}, redis?: {url} }): string` and `placeholderRefs(template): string[]` in `placeholders.mjs`.

- [ ] **Step 1: Write failing tests** `infra-config.test.mjs`: (a) a tag-only image (`postgres:17`) is rejected with a message naming the digest rule; (b) `app.start` together with `app.processes` is rejected; (c) `depends_on` naming an unknown process or forming a cycle is rejected; (d) exactly one `entry: true` process is required when `app.ui` or `base_url` is used; (e) `resolvePlaceholders('{port}', {})` throws (no process context); (f) `{{port}}` resolves to the literal `{port}`; (g) an unknown `{foo.bar}` throws at parse time via `placeholderRefs`; (h) a legacy config with only `app.start` and `base_url` parses unchanged (deep equal to today's result).
- [ ] **Step 2: Run** `node --test tests/validation/infra-config.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the schema entries (with `what`, `why`, `readBy`, as the wizard schema requires, see `configschema.mjs:19-96`) and the validators in `config.mjs`; implement `placeholders.mjs` (no imports).
- [ ] **Step 4: Run** the new test and `tests/validation/config-wizard-schema.test.mjs`. Expected: PASS (the wizard test fails if an entry lacks fields).
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): config schema for services, migrate and processes`.

### Task 2: Sandbox network forms and Docker-socket denies

**Files:**
- Modify: `skills/delivery-orchestrator/core/scripts/lib/sandbox.mjs` (`networkRules` at 196, `sandboxProfile` at 267, `CREDENTIAL_PATHS` at 91)
- Test: `tests/validation/sandbox-ports.test.mjs`

**Interfaces:**
- Produces: `sandboxProfile({ network: { localhostPorts: { bind: number[], connect: number[] } } })` and `{ network: { connectPorts: number[] } }` (browser role; the existing `{ connectPort }` stays and equals `connectPorts: [p]`).

- [ ] **Step 1: Write failing tests** (profile text, as the existing profile tests do): `localhostPorts` renders one `network-outbound (remote ip "localhost:P")` per connect port, one bind/inbound rule per bind port, nothing else; a port outside 1 to 65535, a duplicate-free requirement, an empty `bind` AND empty `connect` rejected; `connectPorts` on a non-browser role rejected; `{ localhostPorts, localhostPort }` together rejected; the rendered profile denies `/var/run/docker.sock` and `~/.docker/run/docker.sock` reads and connects.
- [ ] **Step 2: Run** the test. Expected: FAIL.
- [ ] **Step 3: Implement** both forms in `networkRules`, widen the role check at `sandbox.mjs:272`, add the two socket paths to the denied reads and keep `.docker` in `CREDENTIAL_PATHS`.
- [ ] **Step 4: Run** `sandbox-ports.test.mjs` and the existing sandbox tests (`npm run test:quick`). Expected: PASS.
- [ ] **Step 5: Real enforcement test** (skipped off macOS): under `sandbox-exec`, a process with `connect: [P]` reaches a listener on P and fails on P+1 and on `::1:P`... (`localhost:P` also matches `::1`, so assert the listener on `::1` is reached only if the rule is meant to; document the result in the test).
- [ ] **Step 6: Commit** `feat(delivery-orchestrator): sandbox multi-port network forms and docker socket denies`.

### Task 3: Docker provider core (`services.mjs`)

**Files:**
- Create: `skills/delivery-orchestrator/core/scripts/lib/services.mjs`
- Test: `tests/validation/infra-services.test.mjs`, fake: `tests/fixtures/fake-docker.mjs`

**Interfaces:**
- Produces: `dockerRunArgv(spec: ServiceSpec, { runId, name, secret }): string[]` (pure; the fixed flags from Global Constraints), `provisionServices(specs, { runId, docker, now }): Promise<ServiceHandles>`, `sweepContainers({ docker, runId? }): Promise<{removed: string[]}>`, `listLabeled({ docker }): Promise<string[]>`.
- `ServiceHandles`: `{ postgres?: { port, adminUrl, ownerUrl, appUrl, containerId }, redis?: { port, url, adminUrl, containerId }, stop(): Promise<void> }`.
- `docker` is `async (argv: string[], opts?) => { code, stdout, stderr }` (seam).

- [ ] **Step 1: Write failing tests** with the fake: `dockerRunArgv` contains every fixed flag and no `-v`, `--privileged`, `--network host`, `--volume`; the image is the digest from config; ports are `-p 127.0.0.1::5432`; the superuser password is per run (two calls differ) and appears only as an env arg (`-e POSTGRES_PASSWORD=...`), never in a label; `provisionServices` reads the published port back from `docker port` output `127.0.0.1:49153`, waits for readiness (`pg_isready` / `redis-cli ping` via `docker exec`), and `stop()` runs `docker rm -f -v`; a `docker` that fails to start yields a thrown `InfraFault` (exported class); `sweepContainers` removes every container with label `factory.run` and returns their ids.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Postgres container command includes `-c listen_addresses=*` only inside the container (the published port is loopback); Redis command line: `--requirepass`, `--enable-debug-command no`, `--enable-module-command no`, ACL users written via `--user`/`ACL SETUSER` after start by the driver (see Task 4).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): docker service provider`.

### Task 4: Database bootstrap, template and reset

**Files:**
- Modify: `skills/delivery-orchestrator/core/scripts/lib/services.mjs`
- Test: `tests/validation/infra-bootstrap.test.mjs`

**Interfaces:**
- Produces: `postgresBootstrapSql({ db, owner, app, extensions }): string[]` (pure statements, run as the driver's superuser), `snapshotTemplateSql(db, tpl): string[]`, `cloneFromTemplateSql(db, tpl): string[]`, `resetClusterStateSql(): string[]` (clears `pg_db_role_setting`), `redisAclCommands({ builderUser, builderPassword }): string[][]`, and handle methods `handles.postgres.snapshotTemplate()`, `.cloneFromTemplate()`, `.assertClean()` (throws if `pg_db_role_setting` is non-empty), `handles.redis.restart()`.

- [ ] **Step 1: Write failing tests** (statement text, no Docker): `owner` is `NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION`, owns `db`; `app` is a non-owner with CONNECT and table privileges via default privileges; extensions from config are created by the driver as superuser, and `owner` is not granted `CREATE` on the database for extensions; the template statements set `datallowconn = false` and `REVOKE CONNECT ON DATABASE tpl FROM PUBLIC`; clone statements drop the working database with `FORCE` before `CREATE DATABASE ... TEMPLATE tpl`; Redis ACL: the builder user has an explicit allowlist that includes `INFO`, `PING`, `EVALSHA`, `EVAL`, stream and list/hash/zset/set/string commands BullMQ needs and excludes `CONFIG`, `MODULE`, `DEBUG`, `REPLICAOF`, `SAVE`, `FUNCTION`, `SCRIPT`-debug and `FLUSHALL`; the driver connects only to the `postgres` database.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** the pure builders and the handle methods (using `docker exec ... psql`/`redis-cli` through the seam so the driver speaks SQL without a client library; passwords through env, not argv).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): database bootstrap, template and reset`.

### Task 5: Threat probes against real Docker

**Files:**
- Create: `tests/validation/infra-probes.test.mjs` (skipped unless `FACTORY_TEST_DOCKER=1`), saved result `docs/factory/spikes/infra-probes-<date>.md` (written by the test run script)

**Interfaces:**
- Consumes: `provisionServices`, bootstrap handles (Tasks 3, 4), `sandboxProfile` (Task 2).

- [ ] **Step 1: Write the probes**, each asserting the **specific** error, not just failure: as `owner` and `app`: `COPY t TO PROGRAM 'id'`, `pg_read_file('/etc/passwd')`, `CREATE EXTENSION` of a non-allowlisted extension, `ALTER SYSTEM`, `CREATE ROLE` each fail with SQLSTATE `42501`; connect as `postgres` without a password fails; `owner` and `app` cannot connect to `tpl`; Redis as the builder user: `CONFIG SET`, `MODULE LOAD`, `REPLICAOF`, `DEBUG SLEEP`, `FLUSHALL` return `NOPERM`; state probes: a row, an `ALTER ROLE app SET x.y='1'`, a Redis key, a `FUNCTION LOAD` written in run N are all absent after a reset; from a `sandbox-exec` process using the app profile, connecting to `/var/run/docker.sock`, to a non-listed port and to another run's port is denied; connecting to the published port of its own services works.
- [ ] **Step 2: Run** `FACTORY_TEST_DOCKER=1 node --test tests/validation/infra-probes.test.mjs`. Expected: PASS (if a probe fails, fix Tasks 3, 4 or 2, not the probe).
- [ ] **Step 3: Record** the probe table to the saved spike file.
- [ ] **Step 4: Commit** `test(delivery-orchestrator): infra threat probes`.

### Task 6: `deliver prepare` and startup sweep

**Files:**
- Modify: `skills/delivery-orchestrator/core/scripts/deliver.mjs` (new `prepare` command), `factory.mjs` (sweep at driver start), `lib/services.mjs`
- Test: `tests/validation/infra-prepare.test.mjs`

**Interfaces:**
- Produces: `prepareImages({ config, docker }): Promise<{ pulled: string[], present: string[] }>` (pulls by digest, verifies the digest after the pull, refuses on mismatch), and `startupSweep({ docker })` called before any run (removes labeled containers and volumes from dead runs; a live run is identified by its lock, so the sweep never kills a running verification).

- [ ] **Step 1: Write failing tests** with the fake docker: a mismatch between the requested digest and the pulled image id is an error; `prepare` is idempotent; the sweep removes labeled leftovers and leaves an unlabeled container alone; a held single-driver lock makes the sweep skip containers whose run id matches the live run.
- [ ] **Step 2: Run, implement, run.** Expected: PASS.
- [ ] **Step 3: Commit** `feat(delivery-orchestrator): deliver prepare and startup sweep`.

### Task 7: Normalised infra plan

**Files:**
- Create: `skills/delivery-orchestrator/core/scripts/lib/infraplan.mjs`
- Modify: `verify.mjs` (`appPlan` at 171 calls it)
- Test: `tests/validation/infra-plan.test.mjs`

**Interfaces:**
- Produces: `infraPlan(config, { ui }): { kind: 'api', setup, migrate, seed, services, processes: Process[], entry: string, ui, envExample }` where `Process = { name, start, ready, env, dependsOn, connects, entry }`; a legacy config yields one process `app` with `port` fixed from `base_url` and no services. `startOrder(processes): string[]` (topological, stable). `connectPortsFor(process, handles, ports): { bind: number[], connect: number[] }`.

- [ ] **Step 1: Write failing tests**: legacy config -> single process, same `baseUrl` and `ready` as today's `appPlan`; processes sorted by `depends_on`; `connects` default = all other processes, no services; naming a service in `connects` requires that service to be configured; the `entry` process becomes `ui.origin` and the API base URL; per-process env resolves placeholders with that process's context only (`{port}` is its own), and migrate and seed get the owner URL while runtime processes do not (assert `MIGRATION`-style owner URL absent from api and web env).
- [ ] **Step 2: Run, implement, run.** Expected: PASS; the existing `verify` tests unchanged.
- [ ] **Step 3: Commit** `feat(delivery-orchestrator): normalised multi-process plan`.

### Task 8: Lifecycle integration in `verifyFeature`

**Files:**
- Modify: `skills/delivery-orchestrator/core/scripts/lib/verify.mjs` (lifecycle at 395 to 560; `afterPhase` at 439; `stopRunning` at 445)
- Test: `tests/validation/infra-verify.test.mjs` (fake docker, fake processes through the existing seams)

**Interfaces:**
- Consumes: `infraPlan`, `provisionServices`, `startOrder`, `connectPortsFor`, `sandboxProfile` forms from Tasks 2, 3, 7.
- Adds seams on `verifyFeature`: `seams.docker`, `seams.provision` (defaults to `provisionServices`).

- [ ] **Step 1: Write failing tests**: (a) phase order: provision, setup, migrate, then per scenario run: reset, seed, start in dependency order, ready each, scenario, stop in reverse order, after-phase check; (b) a failing migrate yields `blocked` family `setup` (not a hold, not a pass); (c) a process readiness timeout is `blocked`, not `InfraFault`; (d) a provisioning failure is `InfraFault`, retried once from fresh state, then the feature is held, and the third attempt is refused (max 2 holds, then `awaiting_human`); (e) `afterPhase` fails closed if any process port, service port or labeled container remains; the exemption for services is by recorded container id only; (f) each process receives its own profile with `bind` its port and `connect` its list, and `web` has no connect right to the Postgres port unless configured; (g) legacy config path behaves exactly as before (run the existing verify suite).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Replace the single `running` with `running: Map<name, handle>`; `listening()` checks every run port on both loopbacks; the template snapshot is taken once after migrate; `stopRunning` stops processes in reverse start order then services in a `finally`; classify errors with `InfraFault` only from `services.mjs`.
- [ ] **Step 4: Run** `npm run test:quick`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): verify with services and several processes`.

### Task 9: UI plan, evaluator ports and scenario lint

**Files:**
- Modify: `lib/verify.mjs` (the ui plan and `browser` profile call at 470 to 500), `lib/evaluator.mjs` (allowed origins), `lib/scenarios.mjs` (lint)
- Test: `tests/validation/infra-ui.test.mjs`, `tests/validation/ui-scenarios-lint.test.mjs`

**Interfaces:**
- Consumes: `infraPlan().entry`, `processes[].port`.
- Produces: the browser profile uses `connectPorts: [entryPort, ...ports of processes the entry process lists in connects]`; `--allowed-origins` lists the entry origin plus those api origins; the scenario lint rejects a literal `localhost:<digits>` or `127.0.0.1:<digits>` in any scenario string (applies to every kind; legacy fixtures that used literal URLs are updated in this task).

- [ ] **Step 1: Write failing tests**: browser profile contains exactly the expected `connectPorts`; the evaluator never receives a service port; a scenario containing `http://localhost:4000/x` fails lint with the rule name; a legacy stored set that passed lint before still passes (the lint only rejects literal ports in kinds and fields the repo's own base URL covers; add the exception and say why in a comment).
- [ ] **Step 2: Run, implement, run.** Expected: PASS (`ui-evaluator-*` tests unchanged).
- [ ] **Step 3: Commit** `feat(delivery-orchestrator): ui verification across several processes`.

### Task 10: Template clone in the scenario loop and speed measurement

**Files:**
- Modify: `lib/verify.mjs`, `lib/services.mjs`
- Create: `scripts/infra-timing.mjs` (prints median and p95 per phase over N runs on the fixture)
- Test: `tests/validation/infra-verify.test.mjs` (extend)

- [ ] **Step 1: Write failing test**: with two scenarios, migrate runs once and the template is cloned per scenario run (assert call counts on the fake); Redis is restarted per scenario run; `assertClean` is called and a non-empty `pg_db_role_setting` aborts the run as a fail-closed verification error.
- [ ] **Step 2: Implement, run.** Expected: PASS.
- [ ] **Step 3: Run `infra-timing.mjs`** against the fixture (Task 13) with real Docker; record medians in `docs/factory/spikes/infra-timing-<date>.md`. If median exceeds 10 s or p95 exceeds 15 s, profile per phase and fix (pre-pulled images, tmpfs data, readiness poll 100 ms) before closing the task.
- [ ] **Step 4: Commit** `feat(delivery-orchestrator): template clone per scenario run`.

### Task 11: Readiness C11 to C14

**Files:**
- Modify: `lib/readiness.mjs` (`CHECKS` at 11, `computeLevel` at 30), `references/readiness.md`
- Test: `tests/validation/infra-readiness.test.mjs`

**Interfaces:**
- Produces: C11 (services declared, Docker daemon reachable, pinned images present by digest), C12 (`app.migrate` runs twice against a scratch database without error), C13 (no literal port in `start` argv), C14 (the app reaches `ready` with providers stubbed and no outbound network). They count toward level 4 only when `app.services` is configured; each returns a fix line.

- [ ] **Step 1: Write failing tests** per check with the fake docker and the existing readiness harness (`factory-readiness.test.mjs`): not configured -> not applicable and level unchanged; each failure path produces its fix line; C12 detects a non-idempotent migration.
- [ ] **Step 2: Implement, run.** Expected: PASS and the existing readiness tests unchanged.
- [ ] **Step 3: Commit** `feat(delivery-orchestrator): readiness checks for services`.

### Task 12: G7 environment-sniffing scan

**Files:**
- Modify: `lib/antigaming.mjs` (`SNIFF` patterns, `checkDiff` at 455)
- Test: `tests/validation/factory-antigaming.cases.mjs` (add cases)

- [ ] **Step 1: Write failing cases**: a diff adding `process.env.FACTORY_` reads, the `CI=1` and `NO_COLOR=1` pairing, or an ephemeral-port heuristic (`port > 49151`) in app or migration code is flagged G7; a diff touching only test files or docs is not; existing G1 to G6 cases unchanged.
- [ ] **Step 2: Implement, run.** Expected: PASS.
- [ ] **Step 3: Commit** `feat(delivery-orchestrator): G7 environment sniffing scan`.

### Task 13: Fixture multi-service app

**Files:**
- Create: `tests/fixtures/factory-apps/multi/` (two processes `api` and `web`, Postgres with RLS tables, a Redis-backed counter, a migrate and seed script, a `.product/delivery.json` using the new keys with the image digests of the repo's compose images)
- Test: `tests/validation/infra-fixture.test.mjs` (end to end with real Docker, gated)

- [ ] **Step 1: Build the fixture** (plain Node, no dependencies except the `pg` and `redis` clients vendored in the fixture's `package.json`; `app.setup` installs them through the `registries` network profile).
- [ ] **Step 2: Write the end-to-end test** (gated): a good implementation passes a hidden api scenario and a ui scenario; verify twice from fresh state and assert no leftover container, port or `ipcs`-free directory afterwards.
- [ ] **Step 3: Run** `FACTORY_TEST_DOCKER=1 node --test tests/validation/infra-fixture.test.mjs`. Expected: PASS.
- [ ] **Step 4: Commit** `test(delivery-orchestrator): multi-service fixture app`.

### Task 14: Benchmark cases, crash soak and OffenFlow dry run

**Files:**
- Modify: `bench/factory/` (new cases), `scripts/infra-soak.mjs` (new)
- Create: `docs/factory/spikes/infra-exit-<date>.md`

- [ ] **Step 1: Add bench cases** to the fixture: a missing RLS policy leaking across tenants, a Redis-backed feature that does nothing (stub), a non-idempotent migration, a feature that passes only when run twice in the same database (state carry-over). Hidden scenarios authored through the normal path; **stage by stage with stop and report** (real model spend needs the user's go-ahead before the model-backed run).
- [ ] **Step 2: Crash soak** `infra-soak.mjs`: 50 verification runs, SIGKILL of the driver at each phase in rotation, startup sweep after each, assert zero labeled containers, volumes and listeners. Expected: 0 leftovers.
- [ ] **Step 3: Regression**: `npm test` green; legacy-config 1a and 1b deterministic bench results identical; ui bench within its recorded interval (a model-backed run: ask first).
- [ ] **Step 4: OffenFlow dry run** against a **local checkout the user provides** (read it, do not modify it): `deliver config` draft, `deliver prepare`, setup, migrate, seed, both processes ready, one trivial hidden scenario passes; record timings. Needs the user's checkout path.
- [ ] **Step 5: Record** exit criteria 1 to 6 with numbers in the exit spike file, update `docs/factory/roadmap.md` and `references/verification.md`; commit `docs(factory): phase 1c results`.

---

## Self-review notes

- **Spec coverage:** goals map to Tasks 3, 4, 7, 8, 10 (services, processes, migrate, template); threats T1 to T5 to Tasks 4, 5; T3, T8 to Tasks 2, 9; T4 to Tasks 6, 8; T6 to Task 12; T7 to Task 8 (no brief on `InfraFault`); readiness additions to Task 11; exit criteria 1 to 6 to Tasks 5, 14. Native provider and the `service` sandbox role are Slice E (separate plan). `.factory/**` protection and profile belong to phase 1d.
- **Type consistency:** `ServiceHandles` and `Process` are defined in Tasks 3 and 7 and used unchanged in Task 8; `InfraFault` is exported from `services.mjs` (Task 3) and only thrown there.
- **Risks to watch while building:** Docker Desktop port-forwarding behaviour with `sandbox-exec` rules (`localhost:P` also matches `::1`, Task 2 step 5); `psql` and `redis-cli` availability inside images (they ship in the official images); first-run image pull time must not count toward the overhead gate (Task 6).
