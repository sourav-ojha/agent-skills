// Per-run Postgres and Redis containers for verification (phase 1c, Docker provider). Only the driver calls `docker`, always
// through an injected seam `async (argv, opts) => { code, stdout, stderr }` (dockerCli below is the real one); builder code only
// ever reaches the published loopback ports. The rules this file enforces (spec "Docker provider rules"):
//   - the image comes from the BASE config verbatim and must be pinned by digest;
//   - fixed run flags the repo cannot change: no capabilities, no-new-privileges, pids/memory/cpu caps, read-only root with tmpfs
//     for data, /tmp (and the postgres socket dir), one label `factory.run=<runId>` (never a secret), `-p 127.0.0.1::<port>` so
//     the daemon picks a free loopback port that is read back with `docker port`; no volumes, mounts, host network or privileges;
//   - a per-run random superuser password, passed to the container only (postgres env, redis --requirepass) and exposed only in
//     the handle the driver holds; readiness checks pass it through the docker client's env, never argv; every error message is
//     redacted;
//   - provisioning is all or nothing: on any fault every container started so far is removed, then an InfraFault is thrown.
// InfraFault is the only error thrown for a driver-side service fault; a plain Error means a programmer mistake.
// Task 4 adds roles, the template and per-run resets on top of the handles (ownerUrl, appUrl and redis url stay null here).
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export class InfraFault extends Error {
  constructor(message, { service = null } = {}) {
    super(message);
    this.name = 'InfraFault';
    this.service = service;
  }
}

const DIGEST_IMAGE = /^[a-z0-9][a-z0-9._/-]{0,199}@sha256:[0-9a-f]{64}$/;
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
const SERVICES = {
  postgres: {
    port: 5432,
    user: 'postgres',
    // /var/lib/postgresql covers the VOLUME of postgres 18 images, /var/lib/postgresql/data that of 17 and older; both on tmpfs
    // so the image's VOLUME never becomes an anonymous volume on the host.
    tmpfs: [`/var/lib/postgresql:${TMPFS},mode=1777`, `/var/lib/postgresql/data:${TMPFS},mode=1777`, `/var/run/postgresql:${TMPFS},mode=1777`, `/tmp:${TMPFS},mode=1777`],
    env: (secret) => [`POSTGRES_PASSWORD=${secret}`, 'PGDATA=/var/lib/postgresql/data/pgdata', 'POSTGRES_INITDB_ARGS=--auth-local=scram-sha-256 --auth-host=scram-sha-256'],
    command: () => ['postgres', '-c', 'listen_addresses=*'],
    ready: (id) => ({ argv: ['exec', id, 'pg_isready', '-U', 'postgres', '-h', '127.0.0.1'], ok: (r) => r.code === 0 }),
  },
  redis: {
    port: 6379,
    user: 'redis',
    tmpfs: [`/data:${TMPFS},mode=1777`, `/tmp:${TMPFS},mode=1777`],
    env: () => [],
    // ACL users (the builder's allowlist) are written after start by the driver as admin (Task 4), not with --user here.
    command: (secret) => ['redis-server', '--requirepass', secret, '--enable-debug-command', 'no', '--enable-module-command', 'no'],
    ready: (id, secret) => ({ argv: ['exec', '-e', 'REDISCLI_AUTH', id, 'redis-cli', 'ping'], env: { REDISCLI_AUTH: secret }, ok: (r) => r.code === 0 && r.stdout.trim() === 'PONG' }),
  },
};
const ORDER = ['postgres', 'redis'];

export function newSecret() {
  return crypto.randomBytes(24).toString('hex');
}

// Pure: the `docker run` argv (without the leading `docker`) for one service.
export function dockerRunArgv(spec, { runId, name, secret }) {
  const svc = SERVICES[name];
  if (!svc) throw new Error(`dockerRunArgv: unknown service ${JSON.stringify(name)}`);
  if (typeof spec?.image !== 'string' || !DIGEST_IMAGE.test(spec.image)) throw new Error(`dockerRunArgv: ${name} image must be pinned by digest (name@sha256:<64 hex>)`);
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) throw new Error('dockerRunArgv: invalid run id');
  if (typeof secret !== 'string' || !SECRET.test(secret)) throw new Error('dockerRunArgv: invalid secret');
  const lim = LIMITS[name];
  return [
    'run', '-d',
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
    ...svc.env(secret).flatMap((e) => ['-e', e]),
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

// Calls the seam; a seam that throws (docker missing, spawn failure) becomes an InfraFault. Never puts argv in a message.
async function call(docker, argv, opts, { redact, service, what }) {
  try {
    const r = await docker(argv, opts);
    return { code: r?.code ?? 1, stdout: String(r?.stdout ?? ''), stderr: String(r?.stderr ?? '') };
  } catch (e) {
    throw new InfraFault(redact(`${service ?? 'docker'}: ${what} could not run docker: ${e?.message ?? e}`), { service });
  }
}

const short = (id) => String(id).slice(0, 12);
const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));
const secretFree = (h, keys) => {
  const o = { ...h };
  for (const k of keys) if (o[k] != null) o[k] = '[redacted]';
  return o;
};
const INSPECT = Symbol.for('nodejs.util.inspect.custom');

// Start every configured service (postgres, then redis), read its loopback port back, wait until it is ready.
// specs: config.app.services ({ postgres?: { image, version, extensions? }, redis?: { image, version } }).
// Returns ServiceHandles: { postgres?: { port, adminUrl, ownerUrl: null, appUrl: null, containerId, adminPassword },
//                           redis?: { port, url: null, adminUrl, containerId, adminPassword }, stop() }.
export async function provisionServices(specs, { runId, docker, now = Date.now, sleep = sleepReal, readyTimeoutMs = 60_000, pollMs = 250 } = {}) {
  if (typeof docker !== 'function') throw new Error('provisionServices: docker seam required');
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) throw new Error('provisionServices: invalid run id');
  const names = ORDER.filter((n) => specs?.[n]);
  for (const k of Object.keys(specs || {})) if (!SERVICES[k]) throw new Error(`provisionServices: unknown service ${JSON.stringify(k)}`);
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

  const fault = async (name, message) => {
    try { await stop(); } catch (e) { message += ` (cleanup: ${e.message})`; }
    return new InfraFault(redact(`${name}: ${message}`), { service: name });
  };

  const handles = {};
  for (const name of names) {
    const svc = SERVICES[name];
    const secret = secrets[name];
    const argv = argvs[name];
    let id;
    try {
      const r = await call(docker, argv, {}, { redact, service: name, what: 'run' });
      id = r.stdout.trim();
      if (r.code !== 0 || !CONTAINER_ID.test(id)) {
        if (CONTAINER_ID.test(id)) started.push({ name, id, removed: false });
        throw await fault(name, `docker run failed (code ${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
      }
      started.push({ name, id, removed: false });

      const pr = await call(docker, ['port', id, `${svc.port}/tcp`], {}, { redact, service: name, what: 'port' });
      const port = pr.code === 0 ? parsePublishedPort(pr.stdout) : null;
      if (port === null) throw await fault(name, `published port is not a single 127.0.0.1 binding (docker port said: ${(pr.stdout + pr.stderr).trim().slice(0, 200)})`);

      await waitReady({ docker, name, id, check: svc.ready(id, secret), now, sleep, readyTimeoutMs, pollMs, redact, fault });

      handles[name] = name === 'postgres'
        ? { port, adminUrl: `postgres://postgres:${secret}@127.0.0.1:${port}/postgres`, ownerUrl: null, appUrl: null, containerId: id, adminPassword: secret }
        : { port, url: null, adminUrl: `redis://:${secret}@127.0.0.1:${port}`, containerId: id, adminPassword: secret };
      const safe = () => secretFree(handles[name], ['adminUrl', 'adminPassword']);
      Object.defineProperty(handles[name], 'toJSON', { value: safe, enumerable: false });
      Object.defineProperty(handles[name], INSPECT, { value: safe, enumerable: false });
    } catch (e) {
      if (e instanceof InfraFault) { await stop().catch(() => {}); throw e; }
      throw await fault(name, `unexpected error: ${e?.message ?? e}`);
    }
  }
  Object.defineProperty(handles, 'stop', { value: stop, enumerable: false });
  return handles;
}

async function waitReady({ docker, name, id, check, now, sleep, readyTimeoutMs, pollMs, redact, fault }) {
  const deadline = now() + readyTimeoutMs;
  for (;;) {
    const r = await call(docker, check.argv, check.env ? { env: check.env } : {}, { redact, service: name, what: 'readiness check' });
    if (check.ok(r)) return;
    const st = await call(docker, ['inspect', '--format', '{{.State.Status}}', id], {}, { redact, service: name, what: 'inspect' });
    const status = st.code === 0 ? st.stdout.trim() : 'gone';
    if (status !== 'running' && status !== 'created') throw await fault(name, `container ${short(id)} exited before it was ready (${status}); last log lines: ${await logTail(docker, id, redact, name)}`);
    if (now() >= deadline) throw await fault(name, `container ${short(id)} not ready after ${Math.round(readyTimeoutMs / 1000)} s; last log lines: ${await logTail(docker, id, redact, name)}`);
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

// The real seam: runs the docker CLI without a shell. opts.env is added to the client's env (used to hand a secret to
// `docker exec -e NAME` without putting it in argv). Output is capped; a timeout kills the client.
export function dockerCli(argv, { env = {}, timeoutMs = 120_000, bin = 'docker' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, argv, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const cap = 1024 * 1024;
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { if (stdout.length < cap) stdout += d; });
    child.stderr.on('data', (d) => { if (stderr.length < cap) stderr += d; });
    const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (e) => { clearTimeout(t); reject(e); });
    child.on('close', (code, signal) => { clearTimeout(t); resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr }); });
  });
}
