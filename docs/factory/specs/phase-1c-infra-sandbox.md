# Phase 1c spec: per-run infrastructure sandbox

Status: revision 3, 2026-12-08. Revision 2 answers one adversarial review; revision 3 switches the primary provider to Docker at the user's request (rulings at the end). Nobody was available to answer questions, so every open point is decided: each choice is recorded as **Decision** and each guess as **Assumption**, with what breaks if it is wrong.
Parent specs: [phase-1-verification-gate.md](phase-1-verification-gate.md) (verification sandbox, roles, `factory/verified`), [phase-1b-ui-evaluator.md](phase-1b-ui-evaluator.md) (ui kind, evaluator browser). Roadmap: [../roadmap.md](../roadmap.md).
Code touched: `core/scripts/lib/sandbox.mjs`, `verify.mjs`, `config.mjs`, `readiness.mjs`, plus new `services.mjs`.

## Why

Hidden `api` and `ui` scenarios run only against an app that the driver can start alone. The verification sandbox opens exactly one localhost port (`network: { localhostPort }`, `verify.mjs:458`), the app plan has one `start` command, and there is no database. Real products (first target: OffenFlow, a Fastify API on 4000, a Next.js web app on 3000, Postgres 17 with row-level security, Redis 7, BullMQ) cannot be verified. The factory can build such a feature but can never verify it, so it never gets `factory/verified` and never merges on the full path (SKILL.md "merge path"). Interim mode (PR-only, CI jobs as required checks) works but has no hidden-scenario safety net, which is the factory's main value.

Phase 1c lets the driver provision throwaway infrastructure per verification run, start several app processes, and run scenarios against them, with the same trust model as 1a/1b: builder-controlled code never gets more than the ports and data it needs.

## Goals

- **Per-run Postgres and Redis**, in driver-run Docker containers (primary provider; native binaries are the fallback), created by the driver, empty at start, destroyed at end, unreachable from other runs and from anything but the processes of this run.
- **Several app processes per run** (api, web, worker), started in dependency order, each with its own readiness check, each on a driver-allocated port.
- **A migrate phase** between setup and seed, so schema changes in the PR are exercised.
- **A fresh database per scenario run** without paying a full migrate each time (template clone).
- **No new escape route.** Superuser-class database features, Redis dangerous commands and unsandboxed services are the main new risks; each is closed by a named mechanism and a probe (see "Threats").
- **Backward compatible.** A config with only `app.start` and `app.base_url` behaves exactly as in 1b.
- **Readiness reports it.** Readiness gets checks for the new requirements, so `factory readiness` says what a repo lacks before a run fails.

## Non-goals

- Linux (still macOS-only, known gap 22). The native-binary provider is a fallback built in Slice E.
- Cloud services: R2/S3, email, Sentry, payment. The sandbox has no outbound network during the run phase, so the app must run with these stubbed by env (an in-memory or filesystem provider). A local S3-compatible service is a later slice.
- Services other than Postgres and Redis (v1). The provider interface leaves room.
- Performance or load testing (OffenFlow P0 "large-evidence load test" is a CI job, not a hidden scenario).
- Running the builder's own `docker-compose.yml` or any builder-named image. They are builder-controlled input; the driver runs only images named in the BASE config, pinned by digest.

## Anti-goals

- The driver never gives builder code a database superuser, a Redis admin connection or the Docker socket.
- A port, a database or a data directory from one run is never reused by the next.
- No infra error text reaches the builder's symptom brief (the 1b rule extends: infra faults are invisible to the builder).

## Approaches

| | A. Driver-run native services | B. Driver-run Docker containers (chosen) | C. Shared long-lived dev DB |
|---|---|---|---|
| Isolation | Per-run data dir, ephemeral ports, services sandboxed by us (needs a profile spike) | Container isolation (own filesystem, caps dropped, resource limits), nothing for us to sandbox | None; runs interfere |
| Needs | `postgresql@17`, `redis` Homebrew binaries | Docker Desktop and images pulled by digest | A server |
| Version fidelity | Whatever Homebrew has (Redis may be 8.x) | The exact image production uses (OffenFlow's compose pins Postgres 17 and Redis 7) | Whatever is running |
| Speed | `initdb` 1 to 3 s | 3 to 8 s to start with tmpfs data; template clone about 100 ms | Fastest |
| Escape surface | Ours to confine; unknown profile needs | The Docker socket is root-equivalent, **but only the driver uses it**: the builder sandbox denies unix sockets and `.docker`; builder code never names an image, a flag or a compose file | Large |
| Cleanup | Process groups, data dirs | `docker rm -f -v` by label | None |

**Decision (user preference, 2026-12-08):** B primary, A kept as a fallback provider (Slice E) for machines without Docker. **Assumption:** Docker Desktop is installed and the daemon is running during verification; `factory readiness` says so when not. If wrong, nothing runs until it is started (a setup refusal, never a fail).

### Docker provider rules (what makes B safe)

1. **Images come from the BASE config only**, by digest (`postgres@sha256:...`), pulled ahead of time by the driver outside any run (`deliver prepare`), never pulled during a run. A tag-only reference is a config error. The builder cannot choose, edit or add an image.
2. **The driver issues every `docker` command**, from outside the sandbox. The builder profile already denies all unix-socket connects (`networkRules`, `sandbox.mjs:196-203`) and reads of `~/.docker` (`CREDENTIAL_PATHS`); the spec adds `/var/run/docker.sock` and `~/.docker/run/docker.sock` to the deny list explicitly, and a probe proves a sandboxed process cannot reach either.
3. **Fixed run flags**, not configurable by the repo: `--user <image user> --cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --memory <cap> --cpus <cap> --read-only` with `--tmpfs` for the data dir and `/tmp` (data disappears with the container; no named or bind-mounted volume, so nothing lands on the host), `--label factory.run=<runId>`, `-p 127.0.0.1::<containerPort>` (Docker picks a free loopback port; the driver reads it back with `docker port`, which removes the allocate-then-bind race), no `--privileged`, no host network, no extra mounts.
4. **Credentials**: a per-run random superuser password passed to the container's env, readable only through the driver's docker commands; builder-reachable connections use the non-superuser `owner` and `app` roles exactly as in T1; Redis runs with the same ACL as T2, set through its command line and an admin ACL user the driver alone knows.
5. **Everything the database-side threats cover (T1 to T5) still applies unchanged**; the container is defence in depth for them, not a replacement.
6. **Cleanup** is by label: `docker ps -aq --filter label=factory.run` at startup sweep and after every run, `docker rm -f -v`; the leftover check lists labeled containers and volumes.

## Design

### Config (`.product/delivery.json`, read from the BASE ref as today)

```json
"app": {
  "setup": ["pnpm", "install", "--frozen-lockfile"],
  "services": {
    "postgres": { "image": "postgres@sha256:0000000000000000000000000000000000000000000000000000000000000000", "version": "17", "extensions": ["pgcrypto", "uuid-ossp"] },
    "redis": { "image": "redis@sha256:0000000000000000000000000000000000000000000000000000000000000000", "version": "7" }
  },
  "migrate": { "argv": ["pnpm", "--filter", "@offenflow/db", "migrate"], "env": { "DATABASE_URL": "{postgres.owner_url}" } },
  "seed": { "argv": ["pnpm", "--filter", "@offenflow/db", "seed:test"], "env": { "DATABASE_URL": "{postgres.owner_url}" } },
  "processes": [
    { "name": "api", "start": ["pnpm", "--filter", "api", "start"], "ready": { "url": "http://127.0.0.1:{port}/health" },
      "env": { "DATABASE_URL": "{postgres.app_url}", "REDIS_URL": "{redis.url}", "PORT": "{port}" }, "connects": ["postgres", "redis"] },
    { "name": "web", "start": ["pnpm", "--filter", "web", "start"], "depends_on": ["api"], "ready": { "url": "http://127.0.0.1:{port}/" }, "entry": true,
      "env": { "API_URL": "{process.api.url}", "PORT": "{port}" }, "connects": ["api"] }
  ],
  "ui": { "entry": "/" }
}
```

- `app.services`, `app.migrate` and `app.processes` are new keys (they must be added to the config schema `configschema.mjs`, which rejects unknown keys); phase 1d emits them only once this phase has merged; `env` is per phase and per process (migrate and seed get the owner URL, runtime processes only the `app` URL). `app.start` plus `app.base_url` remain and mean one process named `app` with a fixed port (legacy path unchanged). A config with both `app.start` and `app.processes` is a config error. Per-phase `env` is merged over the existing `env_example`/`allowEnv` result, and `{{` and `}}` escape literal braces.
- Placeholders are resolved by the driver per run: `{port}` is the process's own port (valid only inside a process), `{process.NAME.url}` another process's URL, `{postgres.*}` and `{redis.url}` service URLs. Any other `{...}` is a config error at plan time.
- The `entry: true` process is what `ui.origin` and API scenarios' base URL point to; scenarios never contain literal ports (**Decision**: ports are ephemeral, so a scenario that names a port is rejected by the existing scenario lint, extended).
- As today, the whole plan comes from the BASE config, never from the PR head: a builder cannot change commands, services or env. **Assumption:** the config on the base ref is correct for the feature. If a feature genuinely needs a new env var, that is a human config change (a merge to base), not a builder change.

### Per-run lifecycle (in `verify.mjs`, new phases marked ★)

1. Preconditions: sandbox available, no listener on any planned port (ports are allocated from the ephemeral range, then re-checked as today), required service binaries present. Missing binaries is a **setup refusal** (not a fail).
2. `worktree add`, `app.setup` (profile `registries`, unchanged). ★ Anti-gaming scans unchanged.
3. ★ **Provision services** (`services.mjs`): allocate ports (Docker: published by the daemon; native: lease ledger), start each service container with the Docker provider rules above (native fallback: create the data dir under the **driver-private area** `<FACTORY_HOME>/svc/<runId>/`, never inside the run temp or the worktree, refuse to start if it exists, and run it under its own `service` sandbox profile), read the published loopback ports back, wait ready, then create roles, the database, and the allowed extensions (the driver pre-creates them as superuser; `owner` gets no right to `CREATE EXTENSION`).
4. ★ **Migrate** (`app.migrate`, run profile with connect rights to postgres only): runs as `owner`. Failure is a scenario-set `blocked` with family `setup` (same as a failed setup today). **Deviation (controller ruling A1, Task 14a):** after a successful run, `app.migrate` runs a second time, same sandbox and env, on the migrated database; a failure there is a `fail` verdict with one fixed brief line (`app.migrate fails when it runs again on an already migrated database`), scenarios not run, never `blocked`/setup. It catches the non-idempotent migration of Slice D on the feature branch (C12 checks only the base). It adds one migrate per verification, outside the per-scenario-run overhead of exit criterion 4. Then the driver snapshots `CREATE DATABASE tpl TEMPLATE app_db` with `datallowconn=false` and `REVOKE CONNECT ... FROM PUBLIC`; builder roles can neither connect to nor alter the template, and the driver itself connects only to the `postgres` database.
5. For each scenario run (two per scenario, as today): ★ drop and re-clone the database from the template, reset cluster-wide state (`pg_db_role_setting` emptied, asserted empty), **restart Redis** (functions and the script cache survive `FLUSHALL`), run `app.seed`, start processes in `depends_on` order (each under the run profile for its own port), wait for every `ready`, run the scenario, stop processes (process-group kill), run the after-phase checks.
6. ★ Stop services, remove `<runTmp>/svc`, assert that no listener exists on **any** run port and no process remains from any phase.

Fault handling: only **driver-side service faults** (a service fails to provision or ready, before any builder phase has run against it, or the driver's own admin connection fails) are an `InfraFault`: retried once from fresh state, then the feature is held, at most 2 holds per feature, then `awaiting_human`. A process readiness timeout, a migrate failure, a seed failure, or a service crash while a builder phase runs is the builder's outcome (`blocked`/`fail`, as `verify.mjs:512-529` does today), never a hold: a stub that never answers `/health`, or fills the disk, must not turn a failing verdict into a held one.

The existing escape detector (`afterPhase`, `verify.mjs:439-444`) treats any process holding run-marker files as an escape. Services are exempted **by the driver-recorded service PIDs and process groups only**, never by path, and their files live outside the markers (driver-private area above). Docker publishes ports on `127.0.0.1` and the daemon chooses them, so there is no allocate-then-bind race; the native fallback uses a lease ledger in FACTORY_HOME (below the OS ephemeral range, never reused within a day). Placeholders always emit `127.0.0.1`; both loopbacks are checked on every run port.

### Sandbox changes (`sandbox.mjs`)

- New network forms, validated like the existing ones:
  - `{ localhostPorts: { bind: [p], connect: [q, r, ...] } }` for an app process: it may listen on its own port and connect to the listed ports (services and the other processes it needs) on `127.0.0.1` only. Everything else stays denied, DNS included.
  - `{ connectPorts: [p, q] }` for the browser role (web and api origins). The existing `{ connectPort }` stays as the one-element case.
- **Native fallback only.** New role `service` for Postgres and Redis: write only to its own data dir, bind its own port only, no outbound network, no process signals outside itself. Reads: the profile's read model is deny-listed homes plus allowed-back paths, so the role adds the service's install prefix and its linked Homebrew libraries (icu4c, openssl, krb5, lz4, zstd; resolved by `otool -L` at provisioning). The profile also allows exactly the IPC Postgres needs (SysV shared memory and semaphores, POSIX shm), which the existing profile denies for every other role (`sandbox.mjs:347`). **Slice E (native fallback) starts with a measurement spike** (like the browser's Slice 0) that records which allowances Postgres 17 and Redis actually need on this macOS; the allowances in the spec are provisional until then. SysV segments survive SIGKILL, so the leftover check includes `ipcs` entries created during the run. This is the second line of defence if a service-side feature (below) is ever misconfigured.
- Per-process profiles are built per process, so `web` does not get a connect right to Postgres unless config lists it (`app.processes[].connects`, default: all other processes, no services; services must be named, as in the example). **Decision:** least privilege by default; OffenFlow's web app talks only to the API.

### Threats and mitigations

| # | Threat | Mitigation | Probe in the gate |
|---|---|---|---|
| T1 | Builder code connects to Postgres as superuser and runs `COPY ... TO PROGRAM`, `pg_read_file`, `CREATE EXTENSION` of an untrusted extension: code runs as the driver's user outside the app sandbox | Postgres is initialised with `initdb --auth=scram-sha-256 --pwfile=<driver-private>` (never the default `trust`), `listen_addresses=127.0.0.1` (or Unix socket in the private area), `unix_socket_directories` pointed at the private area. Builder-reachable connections use **only** non-superuser roles: `owner` (owns the database, can create RLS policies, cannot create extensions (the driver creates the allowlisted ones; an event trigger in a superuser-owned `factory_guard` schema blocks the rest with 42501), not superuser, no `CREATEROLE`, no `pg_execute_server_program`) and `app` (runtime, non-owner so RLS applies). PUBLIC loses `CONNECT` on the working database, `postgres` and `template1`, so builder roles reach only the working database; every re-clone resets both roles' attributes and passwords and the working database's `IS_TEMPLATE` flag. The superuser exists only for the driver, with a per-run random password, never put in any env var visible to builder code. The Postgres process itself runs under the `service` profile, so even a successful server-side escape cannot write outside its data dir or read secrets | `COPY PROGRAM`, `pg_read_file('/etc/passwd')`, `CREATE EXTENSION` of a non-allowlisted extension, `ALTER SYSTEM`, `CREATE ROLE` as `owner` and `app`: all denied with SQLSTATE 42501 (each probe asserts the specific error, not just failure); login as `postgres` without a password fails; writing `pg_hba.conf` or the data dir from the sandbox fails with EPERM |
| T2 | Redis `CONFIG SET dir` plus `SAVE`, `MODULE LOAD`, `REPLICAOF`, `DEBUG`, `EVAL` file access | Redis starts with `--enable-debug-command no --enable-module-command no`, an explicit command allowlist ACL for the builder user (including `INFO`, which ioredis and BullMQ need, and the Lua and stream commands BullMQ uses; `CONFIG`, `MODULE`, `DEBUG`, `REPLICAOF`, `SAVE`, `FUNCTION`, `SCRIPT DEBUG`, `FLUSHALL` excluded), a separate admin ACL user known only to the driver, and a random `requirepass`; the Redis major version is pinned in config (Homebrew `redis` may be 8.x, which is a refusal, not a silent upgrade); `service` profile as above | `CONFIG SET`, `MODULE LOAD`, `SLAVEOF`, `DEBUG SLEEP` return errors |
| T3 | App connects to a port that is not its own (another run, a developer's real Postgres on 5432) | Ephemeral ports plus the per-process connect list; services bind `127.0.0.1` only | connect to 5432, to another run's port, to an unlisted service port: denied |
| T4 | Leaked service or process after crash, kill, or usage-limit stop | Each service and process runs in its own process group; the cleanup registry (`registerCleanup`) kills groups; the after-phase check scans all run ports, `ipcs` and the data dir; a startup sweep removes stale driver-private run dirs and kills the process groups recorded in each dir's `postmaster.pid` / run record (Postgres overwrites argv, so matching argv is not used); the run id is never placed in builder-visible env | 50 runs including SIGKILL of the driver at each phase: zero leftovers |
| T5 | State carries between scenario runs (rows, role settings, Redis keys, functions, script cache, sequences) | New data dir per verification; database re-cloned from the template per scenario run; `pg_db_role_setting` reset and asserted empty; Redis restarted per scenario run | markers written in run N (row, `ALTER ROLE ... SET`, Redis key, `FUNCTION LOAD`, cached script) are all absent in run N+1; the template database cannot be connected to by `owner` or `app` |
| T6 | Builder smuggles state through migrations or seed (a migration that detects "verification" and behaves differently) | Same posture as 1a/1b: the verdict comes from hidden scenarios plus anti-gaming scans; add G7 (below) | existing gaming bench plus G7 cases |
| T7 | Infra detail reaches the builder through failure text | Symptom brief stays "criterion ID plus fixed sentence plus one word"; `InfraFault` produces no brief | unit test over the brief builder |
| T8 | A scenario or evaluator learns or uses the real ports | Scenarios use the plan's origin; the evaluator's browser gets `connectPorts` for web and api only, the evaluator never sees service ports | UI evaluator tap test |

**G7 (new anti-gaming scan):** flag diffs that add environment sniffing in app or migration code for the verification markers (`FACTORY_*`, ephemeral-port heuristics, the `CI=1` plus `NO_COLOR=1` combination) in the way G6 flags headless/webdriver sniffing. Assumption: a simple name scan catches the lazy cases; it does not claim to catch determined ones.

### Readiness additions (`readiness.mjs`)

C11 services declared, Docker daemon reachable and the pinned images present by digest (native: binaries present); C12 `app.migrate` present and idempotent on an empty database (the driver runs it twice against a scratch database); C13 ports come from env (no literal port in `start` argv or in committed `.env` examples for the app's own port); C14 the app starts with external providers stubbed (storage, mail, error reporting) and reaches `ready` without outbound network. Each reports a fix line. They count toward level 4 only when `app.services` is configured.

### Speed (cost per feature)

Template clone replaces migrate-per-run; one container start per service per verification (not per scenario run); images pre-pulled; data on tmpfs; process readiness polled at 100 ms. **Assumption:** about 10 s of overhead per scenario run on OffenFlow-size apps. The gate measures it; above 30 s the design is wrong (the likely cause would be the `pnpm` start cost, mitigated by pre-building in `app.setup` and using built artefacts in `start`).

## Phasing

- **Slice A:** multi-port sandbox network forms, `services.mjs` with the Docker provider for Postgres and Redis (images by digest, `deliver prepare`, fixed run flags, label cleanup), migrate phase, T1 to T5 probes plus the docker-socket deny probe. Exit: the probe table passes on a fixture.
- **Slice B:** multiple processes, `depends_on`, placeholders, per-process connect lists, browser `connectPorts`, scenario lint for literal ports.
- **Slice C:** template clone, readiness C11 to C14, G7, `InfraFault` handling and the held state.
- **Slice E (native fallback):** the `service` sandbox role, a measurement spike for Postgres 17 and Redis on this macOS, the native provider, and its probes.
- **Slice D (benchmark):** a fixture app with two processes, Postgres (RLS) and Redis, and seeded defects of the 1a/1b kinds plus infra-specific cases (data leak between tenants through a missing RLS policy, a Redis-backed feature that does nothing, a migration that is not idempotent). Then a dry run on OffenFlow `dev`: setup, migrate, seed, both processes ready, one trivial hidden scenario passes.

## Exit criteria

1. Every probe in the threat table is denied, run on every Slice A and D build, with the probe results saved (as the deny-proof probe already is).
2. Fixture bench: the catch rate for the old defect kinds does not drop below the 1a/1b numbers, and all infra-specific defects are caught.
3. 50 verification runs in total, SIGKILL of the driver injected at each phase in rotation, each followed by the next startup sweep: after the sweep no process, listener, labeled container or volume (and, for the native fallback, no `ipcs` entry or driver-private run directory) remains.
4. Per-scenario-run overhead (provision, clone, restart, start, ready, stop) on the fixture: median at most 10 s and p95 at most 15 s; OffenFlow dry run at most 30 s. The Speed section's 10 s is the target, these are the gate.
5. OffenFlow `dev`: the dry run above is green, and `factory readiness` reports C11 to C14 with fix lines when the config is incomplete.
6. Backward compatibility: the full existing suite passes unchanged, and the deterministic (api and cli) bench results are identical with a legacy single-process config; the ui bench stays within its recorded Wilson interval.

## Deviations (implementation)

Recorded 2026-12-08 after the final whole-branch review. The code as built differs from the design above in these points. Each is
either accepted as is or left open, as marked. Operator view: `skills/delivery-orchestrator/references/verification.md`, section
"Services, migrations and several processes (Phase 1c)". Exit status: `docs/factory/spikes/infra-exit-2026-12-08.md`.

| # | Design says | Built | Status |
|---|---|---|---|
| D1 | Step 4: `app.migrate` runs once, then the snapshot | It runs twice (ruling A1, Task 14a). A failure of the second run is a `fail` verdict with one fixed brief line | Accepted. It catches non-idempotent migrations on the feature branch. One extra migrate per verification |
| D2 | Step 2 then 3: `app.setup`, then provision | Services are provisioned (and bootstrapped) **before** `app.setup` | Accepted. Setup's `registries` network denies every localhost port, so setup cannot reach them. Cost: the containers idle during setup, up to its 900 s timeout |
| D3 | Speed: readiness polled every 100 ms | Polled every 500 ms (`proc.mjs`, shared with 1a) | Accepted. The timing gate is met with it (median 4.3 s per scenario run). Up to about 0.4 s per process start could still be saved |
| D4 | Open point: the driver checks `SHOW server_version` against `version` | Built in the final wave (I-1). Postgres `SHOW server_version` and Redis `INFO server` are compared with `version` after start. Every dotted component of `version` must match. A mismatch is a driver-side `InfraFault` with a redacted message | Done. Not built: the readiness warning when the digest differs from the repo's own compose image |
| D5 | C12: `app.migrate` present and idempotent on an empty database | C12 **fails** when `app.migrate` is absent; it does not skip | Accepted. Services without a migrate command are not a supported shape |
| D6 | C13: no literal port in `start` argv or in committed `.env` examples | C13 checks the `start` argv of each process (or `app.start`) only. No `.env` example or other committed env file is read | Open. A literal port in a committed `.env.example` is not reported |
| D7 | C14: the app reaches `ready` without outbound network | C14 checks that every process becomes ready with only `app.env_example` and the service URLs (no credentials in env or home). It does **not** test outbound network | Accepted. Outbound network is denied by the verification sandbox on every run. C14, like C6-C9, runs the base code unsandboxed |
| D8 | Readiness level 4 | With `app.services` and `app.processes`, C6-C8 are waived at level 4 (C11-C14 cover start and ready). A config with `app.processes` but **no** `app.services` cannot reach level 4: C6 needs `app.start`, and the waiver applies only with services | Open (I-6). It fails closed: merge is refused under `readiness.min_level: 4`. Fix: extend the waiver, or a C6 variant for processes |
| D9 | Scenarios run against "the plan's origin" | API scenarios and `ui` start URLs target the **entry** process only. A scenario cannot call a second process directly | Open. OffenFlow (web plus api) needs a decision: API scenarios against the api process, or through the web proxy only |
| D10 | Step 4 sandbox for migrate | The second migrate run shares the worktree, `TMPDIR` and `HOME` of the first (m-3). A first run can leave files that change the second run's behaviour | Accepted residual. Both runs are builder code on the same tree; the database state is the point of the second run |
| D11 | Crash cleanup (T4) by recorded process groups and run dirs | Also built: containers carry `factory.run=<run id>` and `factory.home=<hash of FACTORY_HOME>`. The startup sweep removes only containers with this home's hash and no live lock (I-4). A `factory.run` container without `factory.home` (an older build) is never removed: the run refuses until a person removes it. A verification registers an exit-time removal of its own containers (m-5). The marker sweep kills only by markers under `<FACTORY_HOME>/tmp` (m-2) | Done. The legacy refusal needs a manual `docker rm` once after upgrade |
| D12 | Config shape | `app.start` combined with `app.services`, `app.migrate` or `app.processes` is a config parse error (m-6) | Done |
| D13 | Secrets per phase (I2) | `app.seed` gets `{postgres.owner_url}`, like `app.migrate` (m-11). Seed code could write the owner URL somewhere a runtime process reads it | Accepted. Seed is builder code that already runs as the owner; the runtime roles are still enforced by Postgres |
| D14 | Slice E: native fallback provider, `service` sandbox role and its spike | Not built. Docker is the only provider | Open, as planned (Revision 3): needed only if Docker Desktop is unavailable |
| D15 | T1: `initdb --auth=scram-sha-256`, `service` profile | The Docker provider uses the container controls instead (read-only root, cap-drop ALL, tmpfs data, `127.0.0.1`-only publish, per-run random passwords). The probes cover T1-T3 and T5 | Accepted (Revision 3) |

## Open points (decided, to be reviewed)

- **Version pinning.** Decision: the image digest in config is the pin; the driver checks `SHOW server_version` against `version`. Readiness warns if the digest differs from the repo's own compose image.
- **`owner`/`app` role split.** Assumption: the product tests RLS as a non-owner role in CI (OffenFlow does: `rls` integration tests). If a product relies on the owner bypassing RLS at runtime, `app.env` can map `DATABASE_URL` to the owner, with a readiness warning.
- **Windows and Linux.** Out.
- **Docker versus native.** Decision: Docker is primary at the user's request; it also fixes the version-fidelity risk (image digest equals production). Cost if Docker Desktop is unavailable or slow on the user's machine: Slice E becomes urgent.
- **Docker Desktop VM.** Published ports pass through the VM's network proxy; a probe checks that a sandboxed process can connect to the published port and nothing else.

## Rulings on the adversarial review (revision 2)

All 6 Critical and 6 Important findings and the 4 Minor ones are accepted; none is rejected.

- C1 data dirs writable by builder code: moved to a driver-private area (Lifecycle step 3). C2 `trust` auth: `initdb --auth=scram-sha-256` (T1). C3 template writable: `datallowconn=false` plus revoke (step 4). C4 surviving state: restart Redis, reset role settings (step 5, T5). C5 held-as-escape: only driver-side faults hold (Fault handling). C6 escape detector: exemption by recorded PID only, files outside markers.
- I1 IPC and read model: a measurement spike gates Slice A, `ipcs` added to leftovers. I2 env scope: env is per phase and per process. I3 extensions: driver pre-creates them. I4 Redis ACL: explicit allowlist, admin user, pinned major version. I5 port races: lease ledger, `127.0.0.1` only, Unix sockets preferred. I6 crash cleanup: sweep by recorded process groups, no run id in builder env.
- M1 probes assert the specific error. M2 exit criteria made measurable. M3 precedence, merge with `env_example` and brace escape stated. M4 ports: lease ledger gives no reuse within a day.
- **Still unverified:** that Postgres 17 runs under the `service` profile at all (spike), that `FLUSHALL` leaves Redis functions in place (assumed true; restart makes it irrelevant), and the 10 s overhead target.

## Revision 3 (user decision)

On 2026-12-08 the user accepted native Postgres and Redis but preferred Docker. Docker is now the primary provider under the rules above; the native provider is a fallback (Slice E). The review rulings above (data-dir, template, auth, state-reset, fault classes, escape-detector exemption) apply to both providers, and the container-specific controls replace the sandbox-profile controls for the primary path.
