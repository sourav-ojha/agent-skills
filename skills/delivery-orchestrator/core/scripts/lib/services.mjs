// Per-run Postgres and Redis containers for verification (phase 1c, Docker provider). Only the driver calls `docker`, always
// through an injected seam `async (argv, opts) => { code, stdout, stderr }` (dockerCli below is the real one); builder code only
// ever reaches the published loopback ports. The rules this file enforces (spec "Docker provider rules"):
//   - the image comes from the BASE config verbatim and must be pinned by digest;
//   - fixed run flags the repo cannot change: no capabilities, no-new-privileges, pids/memory/cpu caps, read-only root with tmpfs
//     for data, /tmp (and the postgres socket dir), one label `factory.run=<runId>` (never a secret), `-p 127.0.0.1::<port>` so
//     the daemon picks a free loopback port that is read back with `docker port`; no volumes, mounts, host network or privileges;
//   - `--pull never`: images are pulled ahead of time by `deliver prepare`, never during a run;
//   - a per-run random superuser password, passed to the container only (postgres through the docker client's env and a bare
//     `-e POSTGRES_PASSWORD`, redis as --requirepass) and exposed only in the handle the driver holds (non-enumerable); readiness
//     checks pass it through the docker client's env, never argv; every error message is redacted;
//   - provisioning is all or nothing: on any fault every container started so far is removed, then every container labeled
//     with this run id (one that was created but never reported its id), then an InfraFault is thrown.
// InfraFault is the only error thrown for a driver-side service fault; a plain Error means a programmer mistake.
// Task 4 (below provisionServices) adds the builder-reachable roles, the protected template, the per-scenario-run reset and the
// Redis builder ACL, as handle methods; ownerUrl, appUrl and the redis url stay null until bootstrap() fills them.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DIGEST_IMAGE, SERVICE_VERSION } from './config.mjs';
export { SERVICE_VERSION };
import { factoryHome } from './factoryhome.mjs';

export class InfraFault extends Error {
  constructor(message, { service = null } = {}) {
    super(message);
    this.name = 'InfraFault';
    this.service = service;
  }
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const SECRET = /^[0-9a-f]{32,128}$/;
const CONTAINER_ID = /^[0-9a-f]{12,64}$/;
const MAX_MSG = 2000;

export const LABEL = 'factory.run';
// Final review I-4: every container also carries the FACTORY_HOME it belongs to (a hash, never the path), so a startup sweep removes
// only its own home's leftovers and never another FACTORY_HOME's live run (the soak, a gated test, a second factory home).
export const HOME_LABEL = 'factory.home';
const HOME_TAG = /^[0-9a-f]{16}$/;
export function homeTag(fh = factoryHome()) {
  let p;
  try { p = fs.realpathSync.native(fh); } catch { p = path.resolve(fh); }
  return crypto.createHash('sha256').update(p).digest('hex').slice(0, 16);
}
export const LIMITS = Object.freeze({
  postgres: Object.freeze({ memory: '1g', cpus: '2' }),
  redis: Object.freeze({ memory: '256m', cpus: '1' }),
});
const PIDS_LIMIT = '512';
const TMPFS = 'rw,noexec,nosuid,nodev';

// Per-service container shape. `user` is the image's own unprivileged user: with every capability dropped the entrypoints could
// not chown or switch user, so they start as that user directly.
const SERVICES = Object.freeze({
  postgres: {
    port: 5432,
    user: 'postgres',
    // /var/lib/postgresql covers the VOLUME of postgres 18 images, /var/lib/postgresql/data that of 17 and older; both on tmpfs
    // so the image's VOLUME never becomes an anonymous volume on the host.
    tmpfs: [`/var/lib/postgresql:${TMPFS},mode=1777`, `/var/lib/postgresql/data:${TMPFS},mode=1777`, `/var/run/postgresql:${TMPFS},mode=1777`, `/tmp:${TMPFS},mode=1777`],
    // POSTGRES_PASSWORD is passed by name only; its value goes through the docker client's env (runEnv), never argv.
    env: () => ['POSTGRES_PASSWORD', 'PGDATA=/var/lib/postgresql/data/pgdata', 'POSTGRES_INITDB_ARGS=--auth-local=scram-sha-256 --auth-host=scram-sha-256'],
    runEnv: (secret) => ({ POSTGRES_PASSWORD: secret }),
    command: () => ['postgres', '-c', 'listen_addresses=*'],
    ready: (id) => ({ argv: ['exec', id, 'pg_isready', '-U', 'postgres', '-h', '127.0.0.1'], ok: (r) => r.code === 0 }),
  },
  redis: {
    port: 6379,
    user: 'redis',
    tmpfs: [`/data:${TMPFS},mode=1777`, `/tmp:${TMPFS},mode=1777`],
    env: () => [],
    runEnv: () => ({}),
    // ACL users (the builder's allowlist) are written after start by the driver as admin (Task 4), not with --user here.
    command: (secret) => ['redis-server', '--requirepass', secret, '--enable-debug-command', 'no', '--enable-module-command', 'no'],
    ready: (id, secret) => ({ argv: ['exec', '-e', 'REDISCLI_AUTH', id, 'redis-cli', 'ping'], env: { REDISCLI_AUTH: secret }, ok: (r) => r.code === 0 && r.stdout.trim() === 'PONG' }),
  },
});
const serviceOf = (name) => (typeof name === 'string' && Object.hasOwn(SERVICES, name) ? SERVICES[name] : null);
const ORDER = ['postgres', 'redis'];

export function newSecret() {
  return crypto.randomBytes(24).toString('hex');
}

// Pure: the `docker run` argv (without the leading `docker`) for one service.
export function dockerRunArgv(spec, { runId, name, secret, home }) {
  const svc = serviceOf(name);
  if (!svc) throw new Error(`dockerRunArgv: unknown service ${JSON.stringify(name)}`);
  if (typeof spec?.image !== 'string' || !DIGEST_IMAGE.test(spec.image)) throw new Error(`dockerRunArgv: ${name} image must be pinned by digest (name@sha256:<64 hex>)`);
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) throw new Error('dockerRunArgv: invalid run id');
  if (typeof secret !== 'string' || !SECRET.test(secret)) throw new Error('dockerRunArgv: invalid secret');
  if (typeof home !== 'string' || !HOME_TAG.test(home)) throw new Error('dockerRunArgv: invalid home tag');
  const lim = LIMITS[name];
  return [
    'run', '-d',
    '--pull', 'never',
    '--user', svc.user,
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--pids-limit', PIDS_LIMIT,
    '--memory', lim.memory,
    '--cpus', lim.cpus,
    '--read-only',
    ...svc.tmpfs.flatMap((t) => ['--tmpfs', t]),
    '--label', `${LABEL}=${runId}`,
    '--label', `${HOME_LABEL}=${home}`,
    '-p', `127.0.0.1::${svc.port}`,
    ...svc.env().flatMap((e) => ['-e', e]),
    spec.image,
    ...svc.command(secret),
  ];
}

// `docker port <id> <port>/tcp` output -> the host port, or null unless every line is a 127.0.0.1 binding of one port.
export function parsePublishedPort(stdout) {
  const lines = String(stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return null;
  let port = null;
  for (const l of lines) {
    const m = /^127\.0\.0\.1:(\d{1,5})$/.exec(l);
    if (!m) return null;
    const p = Number(m[1]);
    if (p < 1 || p > 65535 || (port !== null && p !== port)) return null;
    port = p;
  }
  return port;
}

const redactor = (secrets) => (text) => {
  let s = String(text ?? '');
  for (const x of secrets) if (x) s = s.split(x).join('[redacted]');
  return s.length > MAX_MSG ? s.slice(0, MAX_MSG) + '…' : s;
};

// Calls the seam; a seam that throws (docker missing, spawn failure, timeout) becomes an InfraFault. Never puts argv in a message.
async function call(docker, argv, opts, { redact, service, what }) {
  try {
    const r = await docker(argv, opts);
    return { code: r?.code ?? 1, stdout: String(r?.stdout ?? ''), stderr: String(r?.stderr ?? '') };
  } catch (e) {
    throw new InfraFault(redact(`${what}: could not run docker: ${e?.message ?? e}`), { service });
  }
}

// A provisioning step failed; provisionServices turns it into one InfraFault after cleanup.
class StepFailure extends Error {}
const MISSING_IMAGE = /No such image|Unable to find image|pull access denied|manifest unknown/i;

const short = (id) => String(id).slice(0, 12);
const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

// Start every configured service (postgres, then redis), read its loopback port back, wait until it is ready.
// specs: config.app.services ({ postgres?: { image, version, extensions? }, redis?: { image, version } }).
// Returns ServiceHandles: { postgres?: { port, adminUrl, ownerUrl: null, appUrl: null, containerId, adminPassword },
//                           redis?: { port, url: null, adminUrl, containerId, adminPassword }, stop() }.
export async function provisionServices(specs, { runId, docker, home = homeTag(), now = Date.now, sleep = sleepReal, readyTimeoutMs = 60_000, pollMs = 250 } = {}) {
  if (typeof docker !== 'function') throw new Error('provisionServices: docker seam required');
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) throw new Error('provisionServices: invalid run id');
  const names = ORDER.filter((n) => specs && Object.hasOwn(specs, n) && specs[n]);
  for (const k of Object.keys(specs || {})) if (!serviceOf(k)) throw new Error(`provisionServices: unknown service ${JSON.stringify(k)}`);
  if (names.includes('postgres')) checkExtensions(specs.postgres.extensions ?? []);
  const secrets = Object.fromEntries(names.map((n) => [n, newSecret()]));
  // Every secret the driver knows for this run; bootstrap() adds the role and builder passwords, so they are redacted too.
  const known = Object.values(secrets);
  const redact = redactor(known);
  // Every argv is built (and every spec checked) before anything starts, so programmer misuse never leaves a container behind.
  const argvs = Object.fromEntries(names.map((n) => [n, dockerRunArgv(specs[n], { runId, name: n, secret: secrets[n], home })]));
  const started = []; // { name, id, removed }

  const stop = async () => {
    const failed = [];
    for (const c of [...started].reverse()) {
      if (c.removed) continue;
      const r = await call(docker, ['rm', '-f', '-v', c.id], {}, { redact, service: c.name, what: 'rm' }).catch((e) => ({ code: 1, stdout: '', stderr: e.message }));
      if (r.code === 0 || /No such container/i.test(r.stderr)) c.removed = true;
      else failed.push(`${c.name} ${short(c.id)}: ${redact(r.stderr.trim())}`);
    }
    if (failed.length) throw new InfraFault(`could not remove service containers: ${failed.join('; ')}`, { service: failed.length === 1 ? failed[0].split(' ')[0] : null });
  };

  // Cleanup for any fault: the containers we know, then everything labeled with this run id (a container that was created but
  // failed to start, or whose id never came back, carries the label too). Cleanup errors are appended, never swallowed.
  const fault = async (name, message) => {
    const problems = [];
    try { await stop(); } catch (e) { problems.push(e.message); }
    try { await sweepContainers({ docker, runId }); } catch (e) { problems.push(e.message); }
    if (problems.length) message += ` (cleanup: ${problems.join('; ')})`;
    return new InfraFault(redact(`${name}: ${message}`), { service: name });
  };

  const handles = {};
  for (const name of names) {
    const svc = SERVICES[name];
    const secret = secrets[name];
    try {
      const r = await call(docker, argvs[name], { env: svc.runEnv(secret) }, { redact, service: name, what: 'run' });
      const id = r.stdout.trim();
      if (r.code === 0 && CONTAINER_ID.test(id)) started.push({ name, id, removed: false });
      else if (r.code !== 0 && MISSING_IMAGE.test(r.stderr)) throw new StepFailure(`image ${specs[name].image} is not present locally (docker run never pulls); run \`deliver prepare\` first`);
      else throw new StepFailure(`docker run failed (code ${r.code}): ${redact(r.stderr.trim() || r.stdout.trim())}`);

      const pr = await call(docker, ['port', id, `${svc.port}/tcp`], {}, { redact, service: name, what: 'port' });
      const port = pr.code === 0 ? parsePublishedPort(pr.stdout) : null;
      if (port === null) throw new StepFailure(`published port is not a single 127.0.0.1 binding (docker port said: ${redact((pr.stdout + pr.stderr).trim()).slice(0, 200)})`);

      await waitReady({ docker, name, id, check: svc.ready(id, secret), now, sleep, readyTimeoutMs, pollMs, redact });
      // The configured version (app.services.<name>.version) must match the running server (final review I-1): a digest of
      // another major would otherwise verify silently. A mismatch is a driver-side fault (InfraFault, held as infra).
      if (specs[name].version !== undefined) {
        const got = await serverVersion(docker, name, id, secret, redact);
        if (!versionMatches(specs[name].version, got)) throw new StepFailure(`the server reports version ${got ?? '(unreadable)'}, but app.services.${name}.version is ${JSON.stringify(specs[name].version)}: the image digest and the version must agree (fix the config or the digest, then run \`deliver prepare\`)`);
      }

      const h = name === 'postgres' ? { port, ownerUrl: null, appUrl: null, containerId: id } : { port, url: null, containerId: id };
      // Readable by the driver, but not enumerable: a spread, JSON.stringify or console.log of a handle does not carry them.
      // adminUrl follows h.port (a redis restart can move the published port).
      const adminUrl = name === 'postgres' ? () => `postgres://postgres:${secret}@127.0.0.1:${h.port}/postgres` : () => `redis://:${secret}@127.0.0.1:${h.port}`;
      Object.defineProperty(h, 'adminUrl', { get: adminUrl, enumerable: false });
      Object.defineProperty(h, 'adminPassword', { value: secret, enumerable: false });
      const ctx = { docker, secret, known, redact, now, sleep, readyTimeoutMs, pollMs };
      if (name === 'postgres') attachPostgres(h, ctx, specs.postgres.extensions ?? []);
      else attachRedis(h, ctx);
      handles[name] = h;
    } catch (e) {
      throw await fault(name, e instanceof StepFailure || e instanceof InfraFault ? e.message : `unexpected error: ${e?.message ?? e}`);
    }
  }
  Object.defineProperty(handles, 'stop', { value: stop, enumerable: false });
  return handles;
}

// True when every dotted component of the configured version equals the server's ("17" matches 17.2; "7.2" matches 7.2.5, not 7.4).
export function versionMatches(want, actual) {
  const v = typeof actual === 'string' ? actual.match(/^\d+(?:\.\d+)*/)?.[0] : null;
  if (!v || typeof want !== 'string' || !SERVICE_VERSION.test(want)) return false;
  const a = v.split('.');
  return want.split('.').every((x, i) => a[i] !== undefined && Number(a[i]) === Number(x));
}
// The running server's version: postgres `SHOW server_version` (admin psql), redis `INFO server` -> redis_version. null if unreadable.
async function serverVersion(docker, name, id, secret, redact) {
  if (name === 'postgres') {
    const r = await call(docker, PSQL_ARGV(id), { env: { PGPASSWORD: secret }, input: 'SHOW server_version;\n' }, { redact, service: name, what: 'version check' });
    return r.code === 0 ? (r.stdout.trim().match(/^\d+(?:\.\d+)*/)?.[0] ?? null) : null;
  }
  const r = await call(docker, REDIS_CLI_ARGV(id), { env: { REDISCLI_AUTH: secret }, input: 'INFO server\n' }, { redact, service: name, what: 'version check' });
  return r.code === 0 ? (r.stdout.match(/^redis_version:(\d+(?:\.\d+)*)/m)?.[1] ?? null) : null;
}

async function waitReady({ docker, name, id, check, now, sleep, readyTimeoutMs, pollMs, redact }) {
  const deadline = now() + readyTimeoutMs;
  for (;;) {
    const r = await call(docker, check.argv, check.env ? { env: check.env } : {}, { redact, service: name, what: 'readiness check' });
    if (check.ok(r)) return;
    const st = await call(docker, ['inspect', '--format', '{{.State.Status}}', id], {}, { redact, service: name, what: 'inspect' });
    const status = st.code === 0 ? st.stdout.trim() : 'gone';
    if (status !== 'running' && status !== 'created') throw new StepFailure(`container ${short(id)} exited before it was ready (${status}); last log lines: ${await logTail(docker, id, redact, name)}`);
    if (now() >= deadline) throw new StepFailure(`container ${short(id)} not ready after ${Math.round(readyTimeoutMs / 1000)} s; last log lines: ${await logTail(docker, id, redact, name)}`);
    await sleep(pollMs);
  }
}

async function logTail(docker, id, redact, service) {
  const r = await call(docker, ['logs', '--tail', '20', id], {}, { redact, service, what: 'logs' }).catch(() => null);
  if (!r) return '(no logs)';
  return redact(`${r.stdout}${r.stderr}`.trim().split('\n').slice(-20).join(' | ')) || '(no logs)';
}

async function labeled(docker, runId) {
  if (runId !== undefined && (typeof runId !== 'string' || !RUN_ID.test(runId))) throw new Error('invalid run id');
  const filter = runId === undefined ? `label=${LABEL}` : `label=${LABEL}=${runId}`;
  const r = await call(docker, ['ps', '-aq', '--filter', filter], {}, { redact: redactor([]), service: null, what: 'ps' });
  if (r.code !== 0) throw new InfraFault(`docker ps failed (code ${r.code}): ${redactor([])(r.stderr.trim())}`);
  const ids = r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  for (const id of ids) if (!CONTAINER_ID.test(id)) throw new InfraFault(`docker ps returned an unexpected id ${JSON.stringify(id.slice(0, 80))}`);
  return ids;
}

// Ids (12 hex) of every container labeled factory.run, running or not; with runId, only those of that run.
export async function listLabeled({ docker, runId }) {
  return labeled(docker, runId);
}

// Remove every container labeled factory.run (or only those of runId) with `docker rm -f -v`.
export async function sweepContainers({ docker, runId } = {}) {
  const ids = await labeled(docker, runId);
  const removed = []; const failed = [];
  for (const id of ids) {
    const r = await call(docker, ['rm', '-f', '-v', id], {}, { redact: redactor([]), service: null, what: 'rm' });
    if (r.code === 0 || /No such container/i.test(r.stderr)) removed.push(id);
    else failed.push(`${short(id)}: ${r.stderr.trim().slice(0, 200)}`);
  }
  if (failed.length) throw new InfraFault(`could not remove labeled containers: ${failed.join('; ')}`);
  return { removed };
}

// ---- deliver prepare: the only place an image is pulled (spec "Docker provider rules" 1) -------------------------------------
// `docker run` never pulls (--pull never), so every image a verification needs must already be local: `deliver prepare` pulls the
// images named in the BASE config (the caller passes that parsed config; nothing builder-supplied reaches this) by digest, then
// checks the digest of what it got. present = RepoDigests lists the requested digest; a pull is attempted only otherwise.
const DIGEST_OF = (image) => image.slice(image.indexOf('@') + 1);
async function repoDigests(docker, image, redact) {
  const r = await call(docker, ['image', 'inspect', '--format', '{{json .RepoDigests}}', image], {}, { redact, service: null, what: 'image inspect' });
  if (r.code !== 0) {
    if (/No such (image|object)/i.test(r.stderr)) return null;
    throw new InfraFault(`docker image inspect ${image} failed (code ${r.code}): ${redact(r.stderr.trim().slice(0, 300))}`);
  }
  try { const l = JSON.parse(r.stdout.trim()); return Array.isArray(l) ? l.filter((x) => typeof x === 'string') : []; } catch { throw new InfraFault(`docker image inspect ${image}: unexpected output`); }
}
export async function prepareImages({ config, docker } = {}) {
  if (typeof docker !== 'function') throw new Error('prepareImages: docker seam required');
  const services = config?.app?.services;
  const images = [...new Set(Object.values(services || {}).map((s) => s?.image))];
  for (const image of images) if (typeof image !== 'string' || !DIGEST_IMAGE.test(image)) throw new Error('prepareImages: every image must be pinned by digest (name@sha256:<64 hex>)');
  const redact = redactor([]); // prepare handles no secrets; the redactor is only the shared control-character/length scrub
  const pulled = []; const present = [];
  for (const image of images) {
    const has = (l) => Array.isArray(l) && l.some((d) => d.endsWith(`@${DIGEST_OF(image)}`));
    if (has(await repoDigests(docker, image, redact))) { present.push(image); continue; }
    const r = await call(docker, ['pull', image], {}, { redact, service: null, what: 'pull' });
    if (r.code !== 0) throw new InfraFault(`docker pull ${image} failed (code ${r.code}): ${redact((r.stderr.trim() || r.stdout.trim()).slice(0, 300))}`);
    // Belt and braces: docker itself verifies the digest of what it pulls; this re-checks that the image is now known by it.
    if (!has(await repoDigests(docker, image, redact))) throw new InfraFault(`the image pulled for ${image} does not have the requested digest ${DIGEST_OF(image)}; it was not trusted (is the digest wrong for this platform, or was the image replaced?)`);
    pulled.push(image);
  }
  return { pulled, present };
}

// Read-only counterpart of prepareImages for readiness (C11): which configured images are NOT present locally by digest. Never pulls.
// Returns [{ service, image }]; throws InfraFault when docker cannot answer for an image other than "no such image".
export async function missingImages({ config, docker } = {}) {
  if (typeof docker !== 'function') throw new Error('missingImages: docker seam required');
  const redact = redactor([]);
  const out = [];
  for (const [service, spec] of Object.entries(config?.app?.services || {})) {
    const image = spec?.image;
    if (typeof image !== 'string' || !DIGEST_IMAGE.test(image)) throw new Error('missingImages: every image must be pinned by digest (name@sha256:<64 hex>)');
    const l = await repoDigests(docker, image, redact);
    if (!(Array.isArray(l) && l.some((d) => d.endsWith(`@${DIGEST_OF(image)}`)))) out.push({ service, image });
  }
  return out;
}

// ---- startup sweep (spec "Per-run lifecycle" step 1) ----------------------------------------------------------------------------
// Removes what a dead run left behind: containers (and dangling volumes) carrying the factory.run label whose run is not live per
// isLive(runId). Only labeled objects are ever listed or touched: other people's containers on this machine are never named to docker.
// removed: container ids (12 hex) and `volume:<name>`; skipped: live ones, another FACTORY_HOME's (factory.home differs) and
// unparseable lines (left alone); legacy: objects with no factory.home label, or whose factory.run is not a run id (an older
// version, or not made by a driver): never removed, the caller refuses to start until a person removes them.
export async function startupSweep({ docker, isLive, home } = {}) {
  if (typeof docker !== 'function' || typeof isLive !== 'function') throw new Error('startupSweep: docker and isLive required');
  if (typeof home !== 'string' || !HOME_TAG.test(home)) throw new Error('startupSweep: home tag required');
  const redact = redactor([]); // no secrets here; see prepareImages
  // isLive is evaluated per object, immediately before its removal (never cached): a run that went live since the listing is seen.
  const list = async (argv, what) => {
    const r = await call(docker, argv, {}, { redact, service: null, what });
    if (r.code !== 0) throw new InfraFault(`docker ${what} failed (code ${r.code}): ${redact(r.stderr.trim().slice(0, 300))}`);
    // Each line is a JSON array [name, factory.run, factory.home] (the format quotes every field), so a label value holding spaces,
    // tabs or quotes cannot shift a column. A line that does not parse to exactly three strings is unattributable: null (skipped).
    return r.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      let v; try { v = JSON.parse(l); } catch { v = null; }
      return Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === 'string') ? v : [String(l).slice(0, 64), null, null];
    });
  };
  const removed = []; const skipped = []; const failed = []; const legacy = [];
  const judge = (name, runId, okName, tag) => {
    if (!okName.test(name) || runId === null) { skipped.push(name); return false; }
    if (tag && tag !== home) { skipped.push(name); return false; } // another FACTORY_HOME's
    // No home label, or a factory.run value this driver never writes (spaces, extra tokens): treated as unlabeled. Never removed;
    // the caller refuses to start until a person looks at it.
    if (!tag || !RUN_ID.test(runId)) { legacy.push(name); return false; }
    if (isLive(runId)) { skipped.push(name); return false; }
    return true;
  };
  for (const [id, runId, tag] of await list(['ps', '-a', '--filter', `label=${LABEL}`, '--format', `[{{json .ID}},{{json (.Label "${LABEL}")}},{{json (.Label "${HOME_LABEL}")}}]`], 'ps')) {
    if (!judge(id, runId, CONTAINER_ID, tag)) continue;
    const r = await call(docker, ['rm', '-f', '-v', id], {}, { redact, service: null, what: 'rm' });
    if (r.code === 0 || /No such container/i.test(r.stderr)) removed.push(id); else failed.push(`${short(id)}: ${r.stderr.trim().slice(0, 200)}`);
  }
  for (const [name, runId, tag] of await list(['volume', 'ls', '--filter', `label=${LABEL}`, '--filter', 'dangling=true', '--format', `[{{json .Name}},{{json (.Label "${LABEL}")}},{{json (.Label "${HOME_LABEL}")}}]`], 'volume ls')) {
    if (!judge(name, runId, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/, tag)) continue;
    const r = await call(docker, ['volume', 'rm', name], {}, { redact, service: null, what: 'volume rm' });
    if (r.code === 0 || /no such volume/i.test(r.stderr)) removed.push(`volume:${name}`); else failed.push(`volume ${name}: ${r.stderr.trim().slice(0, 200)}`);
  }
  if (failed.length) throw new InfraFault(`could not remove leftovers: ${failed.join('; ')}`);
  return { removed, skipped, legacy };
}

// The real seam: runs the docker CLI without a shell. The client gets only an allowlisted env (what docker needs to find its
// daemon and config) plus opts.env (used to hand a secret to `-e NAME` without putting it in argv). Output is capped; a timeout
// kills the client and reports code 124.
export const DOCKER_ENV_ALLOW = Object.freeze(['PATH', 'HOME', 'USER', 'TMPDIR', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY']);
// opts.input, when given, is written to the client's stdin (`docker exec -i`): the driver's SQL and Redis commands travel there, so
// role and ACL passwords never appear in argv.
export function dockerCli(argv, { env = {}, input, timeoutMs = 120_000, bin = 'docker', maxOutput = 1024 * 1024 } = {}) {
  const base = {};
  for (const k of DOCKER_ENV_ALLOW) if (process.env[k] !== undefined) base[k] = process.env[k];
  return new Promise((resolve, reject) => {
    const child = spawn(bin, argv, { env: { ...base, ...env }, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    if (input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(String(input)); }
    let stdout = ''; let stderr = ''; let timedOut = false;
    child.stdout.on('data', (d) => { if (stdout.length < maxOutput) stdout = (stdout + d).slice(0, maxOutput); });
    child.stderr.on('data', (d) => { if (stderr.length < maxOutput) stderr = (stderr + d).slice(0, maxOutput); });
    const t = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(t); reject(e); });
    child.on('close', (code, signal) => {
      clearTimeout(t);
      if (timedOut) resolve({ code: 124, stdout, stderr: `${stderr}${stderr ? '\n' : ''}docker timed out after ${timeoutMs} ms` });
      else resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr });
    });
  });
}

// ---- Task 4: roles, database, extensions, template, reset, Redis ACL ----------------------------------------------------------
// Postgres (spec T1, T5, rulings C3, C4, I3):
//   - `owner` (NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS) owns the working database and runs migrate/seed;
//     `app` is a non-owner runtime role (RLS applies) that gets CONNECT on the database and table/sequence/schema privileges
//     through the owner's default privileges. PUBLIC loses CONNECT on the database (and on postgres and template1) and CREATE
//     on schema public.
//   - extensions come from config, only from PG_EXTENSIONS_ALLOWED, and are created by the driver as superuser. A database owner
//     could still create *trusted* extensions on its own, so an event trigger owned by the superuser rejects any CREATE/ALTER
//     EXTENSION that actually changes something when run by a non-superuser (SQLSTATE 42501). `CREATE EXTENSION IF NOT EXISTS`
//     of an already created extension, common in migrations, changes nothing and passes.
//   - the driver connects only to the `postgres` maintenance database (`psql -d postgres`), with one exception: bootstrap
//     `\connect`s once to the working database it has just created, before any builder phase, to create extensions, the guard and
//     default privileges (all per-database). After migrate it never connects to a database builder code has touched.
//   - template: after migrate, `CREATE DATABASE tpl TEMPLATE db`, then ALLOW_CONNECTIONS false (datallowconn = false) and
//     REVOKE CONNECT FROM PUBLIC; tpl stays owned by the superuser, so builder roles can neither connect to nor alter it.
//   - per scenario run: IS_TEMPLATE false and ALLOW_CONNECTIONS false on db, terminate connections, DROP DATABASE db WITH (FORCE),
//     CREATE DATABASE db TEMPLATE tpl OWNER owner ALLOW_CONNECTIONS false, re-apply the database ACL (CREATE DATABASE does not
//     copy it), put owner and app back to their bootstrap attributes and passwords, empty pg_db_role_setting, and only then
//     allow connections (the very last statement); assertClean() checks pg_db_role_setting. A failed clone leaves db closed; a
//     retry starts over. A failed (re-)snapshot leaves no template: cloneFromTemplate refuses until a snapshot succeeds.
//   - identifiers match IDENT and are always double-quoted; the only literals are validated names and generated hex passwords,
//     quoted by sqlLiteral. No builder-controlled string ever enters driver SQL. SQL travels to psql on stdin, never argv.
// Redis (spec T2, ruling I4): the builder user gets an explicit command allowlist (REDIS_BUILDER_COMMANDS), all keys and
// channels. The admin is the `default` user with the per-run requirepass password, known only to the driver; builder code only
// ever gets the builder user's URL. ACL users live in memory only (no aclfile, tmpfs data), so restart() re-applies them.
const IDENT = /^[a-z][a-z0-9_]{0,30}$/;
const RESERVED_IDENT = new Set(['postgres', 'template0', 'template1', 'public', 'default']);

export const PG_NAMES = Object.freeze({ db: 'app', owner: 'app_owner', app: 'app_user', tpl: 'app_template' });
export const REDIS_BUILDER_USER = 'app';
export const PG_EXTENSIONS_ALLOWED = Object.freeze(['pgcrypto', 'uuid-ossp', 'citext', 'pg_trgm', 'btree_gin', 'btree_gist', 'hstore', 'ltree']);
export const ROLE_SETTINGS_COUNT_SQL = 'SELECT count(*) FROM pg_db_role_setting;';

function ident(name) {
  if (typeof name !== 'string' || !IDENT.test(name) || RESERVED_IDENT.has(name) || name.startsWith('pg_')) {
    throw new Error(`invalid identifier ${JSON.stringify(String(name).slice(0, 40))}: must match ${IDENT} and not be reserved`);
  }
  return name;
}
export function sqlIdent(name) {
  return `"${ident(name)}"`;
}
// A standard SQL string literal (standard_conforming_strings is on). Backslashes and NUL are refused outright.
export function sqlLiteral(s) {
  if (typeof s !== 'string' || /[\\\u0000]/.test(s)) throw new Error('sqlLiteral: refused value');
  return `'${s.replace(/'/g, "''")}'`;
}
function secretLiteral(pw) {
  if (typeof pw !== 'string' || !SECRET.test(pw)) throw new Error('invalid generated password');
  return sqlLiteral(pw);
}
function checkExtensions(extensions) {
  if (!Array.isArray(extensions)) throw new Error('postgres extensions must be a list');
  for (const x of extensions) {
    if (!PG_EXTENSIONS_ALLOWED.includes(x)) throw new Error(`postgres extension ${JSON.stringify(String(x).slice(0, 40))} is not allowed (allowed: ${PG_EXTENSIONS_ALLOWED.join(', ')})`);
  }
  return extensions;
}
// The full attribute set of a builder role. Bootstrap creates the roles with it and every clone re-applies it: a role may change
// its own password (ALTER ROLE self PASSWORD), which would otherwise carry over to the next scenario run.
const roleAttrs = (pw) => `LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS CONNECTION LIMIT -1 VALID UNTIL 'infinity' PASSWORD ${pw === undefined ? 'NULL' : secretLiteral(pw)}`;
const roleSql = (name, pw) => `CREATE ROLE ${sqlIdent(name)} WITH ${roleAttrs(pw)};`;

// Pure: put owner and app back to their bootstrap attributes and passwords (omitted password: PASSWORD NULL).
export function resetRolesSql({ owner, app, ownerPassword, appPassword } = {}) {
  const [O, A] = [sqlIdent(owner), sqlIdent(app)];
  if (owner === app) throw new Error('owner and app must be different roles');
  return [`ALTER ROLE ${O} WITH ${roleAttrs(ownerPassword)};`, `ALTER ROLE ${A} WITH ${roleAttrs(appPassword)};`];
}

const GUARD_FN = `CREATE FUNCTION factory_guard.deny_extension() RETURNS event_trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $guard$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) AND EXISTS (SELECT 1 FROM pg_catalog.pg_event_trigger_ddl_commands()) THEN
    RAISE EXCEPTION 'extensions are created by the factory driver only' USING ERRCODE = '42501';
  END IF;
END
$guard$;`;

// Pure: the bootstrap statements, run by the driver as superuser starting in the postgres database (see the notes above).
// Passwords are optional here (omitted: PASSWORD NULL, no password login); bootstrap() always passes generated ones.
export function postgresBootstrapSql({ db, owner, app, extensions, ownerPassword, appPassword }) {
  const [D, O, A] = [sqlIdent(db), sqlIdent(owner), sqlIdent(app)];
  if (owner === app) throw new Error('owner and app must be different roles');
  const exts = checkExtensions(extensions);
  return [
    roleSql(owner, ownerPassword),
    roleSql(app, appPassword),
    `CREATE DATABASE ${D} OWNER ${O};`,
    `REVOKE ALL ON DATABASE ${D} FROM PUBLIC;`,
    `GRANT CONNECT, TEMPORARY ON DATABASE ${D} TO ${A};`,
    // builder roles reach no database but the working one (the driver, a superuser, is unaffected)
    'REVOKE CONNECT, TEMPORARY ON DATABASE postgres FROM PUBLIC;',
    'REVOKE CONNECT, TEMPORARY ON DATABASE template1 FROM PUBLIC;',
    `\\connect ${ident(db)}`,
    'REVOKE CREATE ON SCHEMA public FROM PUBLIC;',
    `GRANT USAGE ON SCHEMA public TO ${A};`,
    ...exts.map((x) => `CREATE EXTENSION IF NOT EXISTS "${x}";`),
    'CREATE SCHEMA factory_guard;',
    'REVOKE ALL ON SCHEMA factory_guard FROM PUBLIC;',
    GUARD_FN,
    "CREATE EVENT TRIGGER factory_deny_extension ON ddl_command_end WHEN TAG IN ('CREATE EXTENSION', 'ALTER EXTENSION') EXECUTE FUNCTION factory_guard.deny_extension();",
    `ALTER DEFAULT PRIVILEGES FOR ROLE ${O} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${A};`,
    `ALTER DEFAULT PRIVILEGES FOR ROLE ${O} GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ${A};`,
    `ALTER DEFAULT PRIVILEGES FOR ROLE ${O} GRANT USAGE ON SCHEMAS TO ${A};`,
  ];
}

const terminateSql = (db) => `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${sqlLiteral(ident(db))} AND pid <> pg_backend_pid();`;
// Before the working database is terminated and copied or dropped: undo IS_TEMPLATE (its owner can set it, and a template
// database cannot be dropped) and refuse new connections, so a reconnecting builder process cannot race the terminate.
// Guarded: the database may be missing (a scenario run dropped it; the owner may).
const lockDbSql = (db) => `DO $lock$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_database WHERE datname = ${sqlLiteral(ident(db))}) THEN
    ALTER DATABASE ${sqlIdent(db)} WITH IS_TEMPLATE false;
    ALTER DATABASE ${sqlIdent(db)} WITH ALLOW_CONNECTIONS false;
  END IF;
END
$lock$;`;

// Pure: snapshot the migrated working database into the protected template (from the postgres database).
export function snapshotTemplateSql(db, tpl) {
  const [D, T] = [sqlIdent(db), sqlIdent(tpl)];
  if (db === tpl) throw new Error('template and working database must differ');
  return [
    lockDbSql(db),
    terminateSql(db),
    `DROP DATABASE IF EXISTS ${T} WITH (FORCE);`,
    `CREATE DATABASE ${T} TEMPLATE ${D};`,
    `ALTER DATABASE ${T} WITH ALLOW_CONNECTIONS false;`,
    `REVOKE CONNECT, TEMPORARY ON DATABASE ${T} FROM PUBLIC;`,
    `ALTER DATABASE ${D} WITH ALLOW_CONNECTIONS true;`,
  ];
}

// Pure: re-clone the working database from the template (from the postgres database). owner and app are required: the clone is
// owned by owner and CREATE DATABASE does not copy the database ACL, so app's CONNECT is granted again. Both roles are put back
// to their bootstrap attributes and passwords (resetRolesSql) and pg_db_role_setting is emptied (resetClusterStateSql), all before
// the final statement opens the database.
export function cloneFromTemplateSql(db, tpl, { owner, app, ownerPassword, appPassword } = {}) {
  const [D, T, O, A] = [sqlIdent(db), sqlIdent(tpl), sqlIdent(owner), sqlIdent(app)];
  if (db === tpl) throw new Error('template and working database must differ');
  return [
    lockDbSql(db),
    terminateSql(db),
    `DROP DATABASE IF EXISTS ${D} WITH (FORCE);`,
    // created closed (CREATE DATABASE does not copy datallowconn): nothing connects until every reset below is done, and a clone
    // that fails partway leaves a database nobody can reach; a retry starts over from the lock block.
    `CREATE DATABASE ${D} TEMPLATE ${T} OWNER ${O} ALLOW_CONNECTIONS false;`,
    `REVOKE ALL ON DATABASE ${D} FROM PUBLIC;`,
    `GRANT CONNECT, TEMPORARY ON DATABASE ${D} TO ${A};`,
    ...resetRolesSql({ owner, app, ownerPassword, appPassword }),
    ...resetClusterStateSql(),
    `ALTER DATABASE ${D} WITH ALLOW_CONNECTIONS true;`,
  ];
}

// Pure: empty pg_db_role_setting (ALTER ROLE ... SET / ALTER DATABASE ... SET / ALTER ROLE ... IN DATABASE ... SET left by a
// scenario run). Names come from the catalogs and are quoted with format('%I'); a row naming nothing fails the block (closed).
export function resetClusterStateSql() {
  return [`DO $reset$
DECLARE r record;
BEGIN
  FOR r IN SELECT s.setdatabase, s.setrole, d.datname, a.rolname FROM pg_catalog.pg_db_role_setting s
           LEFT JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase LEFT JOIN pg_catalog.pg_roles a ON a.oid = s.setrole LOOP
    IF r.setrole = 0 THEN EXECUTE format('ALTER DATABASE %I RESET ALL', r.datname);
    ELSIF r.setdatabase = 0 THEN EXECUTE format('ALTER ROLE %I RESET ALL', r.rolname);
    ELSE EXECUTE format('ALTER ROLE %I IN DATABASE %I RESET ALL', r.rolname, r.datname);
    END IF;
  END LOOP;
END
$reset$;`];
}

// The builder's Redis commands: what ioredis and BullMQ (v5: queue, worker, flow producer, events, Lua scripts) send, directly
// or from their Lua scripts (Redis checks the ACL for redis.call too). Deliberately absent: CONFIG, MODULE, DEBUG, REPLICAOF,
// SLAVEOF, SAVE, BGSAVE, BGREWRITEAOF, FUNCTION, FCALL, SCRIPT FLUSH/KILL/DEBUG, FLUSHALL, FLUSHDB, SHUTDOWN, ACL, MONITOR,
// MIGRATE, DUMP/RESTORE, SYNC/PSYNC, SWAPDB, CLUSTER, FAILOVER, CLIENT LIST/KILL/PAUSE, OBJECT, MEMORY, LATENCY, SORT, WAIT.
// Lua scripts run under the same ACL, so EVAL gives nothing beyond this list (and the scripting engine has no file access).
export const REDIS_BUILDER_COMMANDS = Object.freeze([
  // connection and server info
  'auth', 'hello', 'ping', 'echo', 'select', 'quit', 'reset', 'info', 'time', 'client|setname', 'client|setinfo', 'client|id', 'client|getname',
  // scripting (BullMQ is Lua-based)
  'eval', 'evalsha', 'script|load', 'script|exists',
  // keyspace
  'del', 'unlink', 'exists', 'expire', 'pexpire', 'expireat', 'pexpireat', 'ttl', 'pttl', 'persist', 'type', 'keys', 'scan', 'rename', 'renamenx', 'dbsize',
  // strings
  'get', 'set', 'setnx', 'setex', 'psetex', 'getset', 'getdel', 'getex', 'mget', 'mset', 'msetnx', 'incr', 'incrby', 'incrbyfloat', 'decr', 'decrby', 'append', 'strlen',
  // hashes
  'hset', 'hsetnx', 'hget', 'hmset', 'hmget', 'hgetall', 'hdel', 'hexists', 'hincrby', 'hincrbyfloat', 'hkeys', 'hvals', 'hlen', 'hscan', 'hstrlen',
  // lists
  'lpush', 'rpush', 'lpushx', 'rpushx', 'lpop', 'rpop', 'lrange', 'llen', 'lrem', 'lindex', 'lset', 'ltrim', 'linsert', 'lpos', 'lmove', 'blmove', 'rpoplpush', 'brpoplpush', 'blpop', 'brpop',
  // sets
  'sadd', 'srem', 'smembers', 'sismember', 'smismember', 'scard', 'spop', 'srandmember', 'sscan', 'sinter', 'sunion', 'sdiff',
  // sorted sets
  'zadd', 'zrem', 'zrange', 'zrangebyscore', 'zrevrange', 'zrevrangebyscore', 'zrangebylex', 'zcard', 'zscore', 'zmscore', 'zincrby', 'zcount', 'zrank', 'zrevrank',
  'zpopmin', 'zpopmax', 'bzpopmin', 'bzpopmax', 'zremrangebyscore', 'zremrangebyrank', 'zscan',
  // streams
  'xadd', 'xread', 'xrange', 'xrevrange', 'xlen', 'xdel', 'xtrim', 'xgroup', 'xack', 'xreadgroup', 'xinfo', 'xclaim', 'xautoclaim', 'xpending',
  // pub/sub
  'publish', 'subscribe', 'psubscribe', 'unsubscribe', 'punsubscribe',
  // transactions
  'multi', 'exec', 'discard', 'watch', 'unwatch',
]);

// Pure: the redis-cli commands (run as the admin `default` user) that create the builder user with exactly that allowlist.
export function redisAclCommands({ builderUser, builderPassword }) {
  ident(builderUser);
  if (typeof builderPassword !== 'string' || !SECRET.test(builderPassword)) throw new Error('invalid generated password');
  return [['ACL', 'SETUSER', builderUser, 'reset', 'on', `>${builderPassword}`, '~*', '&*', '-@all', ...REDIS_BUILDER_COMMANDS.map((c) => `+${c}`)]];
}

const PSQL_ARGV = (id) => ['exec', '-i', '-e', 'PGPASSWORD', id, 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres'];
const REDIS_CLI_ARGV = (id) => ['exec', '-i', '-e', 'REDISCLI_AUTH', id, 'redis-cli'];
const define = (h, name, fn) => Object.defineProperty(h, name, { value: fn, enumerable: false });

async function psql(h, ctx, statements, what) {
  const r = await call(ctx.docker, PSQL_ARGV(h.containerId), { env: { PGPASSWORD: ctx.secret }, input: statements.join('\n') + '\n' }, { redact: ctx.redact, service: 'postgres', what });
  if (r.code !== 0) throw new InfraFault(ctx.redact(`postgres ${what} failed (code ${r.code}): ${(r.stderr.trim() || r.stdout.trim()).slice(0, 500)}`), { service: 'postgres' });
  return r;
}

function attachPostgres(h, ctx, extensions) {
  const st = { bootstrapped: false, busy: false, snapshotted: false, ownerPassword: null, appPassword: null };
  const N = PG_NAMES;
  define(h, 'bootstrap', async () => {
    if (st.bootstrapped || st.busy) throw new Error('postgres.bootstrap: bootstrap already running or done');
    st.busy = true;
    try {
      const ownerPassword = newSecret(); const appPassword = newSecret();
      ctx.known.push(ownerPassword, appPassword);
      await psql(h, ctx, postgresBootstrapSql({ db: N.db, owner: N.owner, app: N.app, extensions, ownerPassword, appPassword }), 'bootstrap');
      Object.assign(st, { ownerPassword, appPassword });
      h.ownerUrl = `postgres://${N.owner}:${ownerPassword}@127.0.0.1:${h.port}/${N.db}`;
      h.appUrl = `postgres://${N.app}:${appPassword}@127.0.0.1:${h.port}/${N.db}`;
      st.bootstrapped = true;
    } finally { st.busy = false; }
  });
  define(h, 'snapshotTemplate', async () => {
    if (!st.bootstrapped) throw new Error('postgres.snapshotTemplate: bootstrap first');
    // A re-snapshot drops the old template first, so until this one succeeds there is no template to clone from.
    st.snapshotted = false;
    await psql(h, ctx, snapshotTemplateSql(N.db, N.tpl), 'snapshotTemplate');
    st.snapshotted = true;
  });
  define(h, 'cloneFromTemplate', async () => {
    if (!st.snapshotted) throw new Error('postgres.cloneFromTemplate: snapshotTemplate first');
    // one psql input; its last statement opens the database, so nothing may follow it
    await psql(h, ctx, cloneFromTemplateSql(N.db, N.tpl, { owner: N.owner, app: N.app, ownerPassword: st.ownerPassword, appPassword: st.appPassword }), 'cloneFromTemplate');
  });
  // Fails closed: a failed query, or output that is not exactly one count, is a fault, never "clean".
  define(h, 'assertClean', async () => {
    const r = await psql(h, ctx, [ROLE_SETTINGS_COUNT_SQL], 'assertClean');
    const out = r.stdout.trim();
    if (!/^\d+$/.test(out)) throw new InfraFault(ctx.redact(`postgres assertClean: unexpected output ${JSON.stringify(out.slice(0, 80))}`), { service: 'postgres' });
    if (Number(out) !== 0) throw new InfraFault(`postgres assertClean: pg_db_role_setting is not empty (${Number(out)} rows)`, { service: 'postgres' });
  });
}

function attachRedis(h, ctx) {
  const st = { builderPassword: null };
  const applyAcl = async (what) => {
    const cmds = redisAclCommands({ builderUser: REDIS_BUILDER_USER, builderPassword: st.builderPassword });
    const r = await call(ctx.docker, REDIS_CLI_ARGV(h.containerId), { env: { REDISCLI_AUTH: ctx.secret }, input: cmds.map((c) => c.join(' ')).join('\n') + '\n' }, { redact: ctx.redact, service: 'redis', what });
    const replies = r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    if (r.code !== 0 || replies.length !== cmds.length || replies.some((x) => x !== 'OK')) {
      throw new InfraFault(ctx.redact(`redis ${what}: ACL SETUSER failed (code ${r.code}): ${(r.stdout.trim() + ' ' + r.stderr.trim()).trim().slice(0, 300)}`), { service: 'redis' });
    }
  };
  define(h, 'bootstrap', async () => {
    if (st.builderPassword) throw new Error('redis.bootstrap: bootstrap already running or done');
    const pw = newSecret();
    ctx.known.push(pw);
    st.builderPassword = pw;
    try {
      await applyAcl('bootstrap');
    } catch (e) { st.builderPassword = null; throw e; }
    h.url = `redis://${REDIS_BUILDER_USER}:${pw}@127.0.0.1:${h.port}`;
  });
  // Per scenario run (T5: functions and the script cache survive FLUSHALL). Data and runtime ACL users are lost with the
  // restart, and the daemon may publish a different loopback port, so the port is read back and the ACL re-applied.
  define(h, 'restart', async () => {
    if (!st.builderPassword) throw new Error('redis.restart: bootstrap first');
    const fail = (m) => new InfraFault(ctx.redact(`redis restart: ${m}`), { service: 'redis' });
    const r = await call(ctx.docker, ['restart', h.containerId], {}, { redact: ctx.redact, service: 'redis', what: 'restart' });
    if (r.code !== 0) throw fail(`docker restart failed (code ${r.code}): ${r.stderr.trim().slice(0, 300)}`);
    try {
      await waitReady({ docker: ctx.docker, name: 'redis', id: h.containerId, check: SERVICES.redis.ready(h.containerId, ctx.secret), now: ctx.now, sleep: ctx.sleep, readyTimeoutMs: ctx.readyTimeoutMs, pollMs: ctx.pollMs, redact: ctx.redact });
    } catch (e) { throw fail(e.message); }
    const pr = await call(ctx.docker, ['port', h.containerId, `${SERVICES.redis.port}/tcp`], {}, { redact: ctx.redact, service: 'redis', what: 'port' });
    const port = pr.code === 0 ? parsePublishedPort(pr.stdout) : null;
    if (port === null) throw fail('published port is not a single 127.0.0.1 binding after restart');
    await applyAcl('restart');
    // only now, so a failed restart never leaves a handle that points at a port without the builder user
    h.port = port;
    h.url = `redis://${REDIS_BUILDER_USER}:${st.builderPassword}@127.0.0.1:${h.port}`;
  });
}
