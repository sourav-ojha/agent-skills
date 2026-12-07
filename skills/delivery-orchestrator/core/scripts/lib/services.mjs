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
// Task 4 adds roles, the template and per-run resets on top of the handles (ownerUrl, appUrl and redis url stay null here).
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { DIGEST_IMAGE } from './config.mjs';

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
export function dockerRunArgv(spec, { runId, name, secret }) {
  const svc = serviceOf(name);
  if (!svc) throw new Error(`dockerRunArgv: unknown service ${JSON.stringify(name)}`);
  if (typeof spec?.image !== 'string' || !DIGEST_IMAGE.test(spec.image)) throw new Error(`dockerRunArgv: ${name} image must be pinned by digest (name@sha256:<64 hex>)`);
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) throw new Error('dockerRunArgv: invalid run id');
  if (typeof secret !== 'string' || !SECRET.test(secret)) throw new Error('dockerRunArgv: invalid secret');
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
export async function provisionServices(specs, { runId, docker, now = Date.now, sleep = sleepReal, readyTimeoutMs = 60_000, pollMs = 250 } = {}) {
  if (typeof docker !== 'function') throw new Error('provisionServices: docker seam required');
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) throw new Error('provisionServices: invalid run id');
  const names = ORDER.filter((n) => specs && Object.hasOwn(specs, n) && specs[n]);
  for (const k of Object.keys(specs || {})) if (!serviceOf(k)) throw new Error(`provisionServices: unknown service ${JSON.stringify(k)}`);
  const secrets = Object.fromEntries(names.map((n) => [n, newSecret()]));
  const redact = redactor(Object.values(secrets));
  // Every argv is built (and every spec checked) before anything starts, so programmer misuse never leaves a container behind.
  const argvs = Object.fromEntries(names.map((n) => [n, dockerRunArgv(specs[n], { runId, name: n, secret: secrets[n] })]));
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

      const h = name === 'postgres' ? { port, ownerUrl: null, appUrl: null, containerId: id } : { port, url: null, containerId: id };
      // Readable by the driver, but not enumerable: a spread, JSON.stringify or console.log of a handle does not carry them.
      const adminUrl = name === 'postgres' ? `postgres://postgres:${secret}@127.0.0.1:${port}/postgres` : `redis://:${secret}@127.0.0.1:${port}`;
      Object.defineProperty(h, 'adminUrl', { value: adminUrl, enumerable: false });
      Object.defineProperty(h, 'adminPassword', { value: secret, enumerable: false });
      handles[name] = h;
    } catch (e) {
      throw await fault(name, e instanceof StepFailure || e instanceof InfraFault ? e.message : `unexpected error: ${e?.message ?? e}`);
    }
  }
  Object.defineProperty(handles, 'stop', { value: stop, enumerable: false });
  return handles;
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

// Ids of every container labeled factory.run, running or not.
export async function listLabeled({ docker }) {
  return labeled(docker);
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

// The real seam: runs the docker CLI without a shell. The client gets only an allowlisted env (what docker needs to find its
// daemon and config) plus opts.env (used to hand a secret to `-e NAME` without putting it in argv). Output is capped; a timeout
// kills the client and reports code 124.
export const DOCKER_ENV_ALLOW = Object.freeze(['PATH', 'HOME', 'USER', 'TMPDIR', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY']);
export function dockerCli(argv, { env = {}, timeoutMs = 120_000, bin = 'docker', maxOutput = 1024 * 1024 } = {}) {
  const base = {};
  for (const k of DOCKER_ENV_ALLOW) if (process.env[k] !== undefined) base[k] = process.env[k];
  return new Promise((resolve, reject) => {
    const child = spawn(bin, argv, { env: { ...base, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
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
