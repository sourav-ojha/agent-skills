// Phase 1c Task 11: readiness C11-C14 (services) against the fake docker. Not applicable without app.services; no real Docker needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, tmpDir } from './helpers.mjs';

const SK = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib');
const rd = await import(path.join(SK, 'readiness.mjs'));
const c = await import(path.join(SK, 'config.mjs'));
const ic = await import(path.join(SK, 'infrachecks.mjs'));
const { createFakeDocker } = await import(path.join(REPO, 'tests', 'fixtures', 'fake-docker.mjs'));

const PG = `postgres@sha256:${'a'.repeat(64)}`;
const RD_ = `redis@sha256:${'b'.repeat(64)}`;
const sh = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
const st = (id, status) => ({ id, status });

const SERVER = `import http from 'node:http';
if (!/^postgres:\\/\\/app_user:/.test(process.env.DATABASE_URL || '')) { console.error('no app_url'); process.exit(1); }
if (process.env.AWS_SECRET_ACCESS_KEY) process.exit(1);
if (!/factory-c14-/.test(process.env.HOME || '') || !/factory-c14-/.test(process.env.TMPDIR || '')) { console.error('not a private home'); process.exit(1); }
http.createServer((q, r) => r.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');
`;
const MIGRATE_OK = `if (!/factory-c1[24]-/.test(process.env.HOME || '')) process.exit(4);\nif (!/^postgres:\\/\\/app_owner:/.test(process.env.DATABASE_URL || '')) process.exit(3);\n`;
const MIGRATE_ONCE = MIGRATE_OK + `import fs from 'node:fs';\nif (fs.existsSync('.ran')) { console.error('relation already exists'); process.exit(1); }\nfs.writeFileSync('.ran', '1');\n`;
const MIGRATE_EXT = `console.error('ERROR: permission denied to create extension "postgis"'); process.exit(1);\n`;

const APP = (over = {}) => ({
  services: { postgres: { image: PG, version: '17' } },
  migrate: { argv: ['node', 'migrate.mjs'], env: { DATABASE_URL: '{postgres.owner_url}' } },
  processes: [{ name: 'api', start: ['node', 'server.mjs'], ready: { url: 'http://127.0.0.1:{port}/', timeout_s: 3 }, env: { DATABASE_URL: '{postgres.app_url}' } }],
  ...over,
});

function mkRepo({ app, files = {}, docker = {} } = {}) {
  const root = tmpDir('infra-rd-');
  const origin = path.join(root, 'origin.git'), work = path.join(root, 'work');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, work);
  sh(work, 'config', 'user.email', 't@x'); sh(work, 'config', 'user.name', 't');
  const all = { 'server.mjs': SERVER, 'migrate.mjs': MIGRATE_OK, ...files, 'README.md': 'hi\n' };
  for (const [f, body] of Object.entries(all)) { fs.mkdirSync(path.dirname(path.join(work, f)), { recursive: true }); fs.writeFileSync(path.join(work, f), body); }
  sh(work, 'add', '-A'); sh(work, 'commit', '-q', '-m', 'init'); sh(work, 'push', '-q', '-u', 'origin', 'main');
  const parsed = c.parseConfig({ app });
  assert.deepEqual(parsed.errors, [], 'test config must be valid');
  const fake = createFakeDocker({ images: [PG, RD_], ...docker });
  const trees = [];
  const ctx = rd.makeCtx({
    root: work, config: parsed.config, base: 'main', gh: () => ({ code: 0, out: '', err: '' }), repo: 'o/r',
    worktree: (sha) => { const w = rd.gitWorktree(work, sha); trees.push(w); return w; },
    docker: fake.docker, svcOpts: { sleep: async () => {}, pollMs: 1 },
  });
  const recorded = [];
  ctx.recordRunId = (id) => recorded.push([id, [...fake.containers.values()].length]);
  return { ctx, fake, work, root, trees, recorded, cleanup: () => { for (const t of trees) t.remove(); fs.rmSync(root, { recursive: true, force: true }); } };
}
const only = async (r, ...ids) => Object.fromEntries((await rd.runChecks(r.ctx, { only: ids })).map((x) => [x.id, x]));
const noContainers = (r) => assert.equal([...r.fake.containers.values()].length, 0, 'scratch containers are removed');

test('INFRA_CHECKS: C11-C14 are level 4; CHECKS itself is unchanged', () => {
  assert.deepEqual(rd.INFRA_CHECKS.map((x) => x.id), ['C11', 'C12', 'C13', 'C14']);
  assert.ok(rd.INFRA_CHECKS.every((x) => x.level === 4));
  assert.deepEqual(rd.INFRA_CHECKS.filter((x) => x.runsCommands).map((x) => x.id), ['C12', 'C14']);
  assert.ok(!rd.CHECKS.some((x) => x.id === 'C11'));
});

test('computeLevel: C11-C14 skip or missing do not block level 4; a failure gives level 3', () => {
  const base = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8'].map((id) => st(id, 'pass'));
  assert.equal(rd.computeLevel(base), 4);
  for (const id of ['C11', 'C12', 'C13', 'C14']) {
    assert.equal(rd.computeLevel([...base, st(id, 'skip')]), 4);
    assert.equal(rd.computeLevel([...base, st(id, 'pass')]), 4);
    assert.equal(rd.computeLevel([...base, st(id, 'fail')]), 3, id);
    assert.equal(rd.computeLevel([...base, st(id, 'unstable')]), 3, id);
  }
});

test('needsFix: a skipped infra check is not a fix item; a failed one is; every one has a fix line', () => {
  for (const id of ['C11', 'C12', 'C13', 'C14']) {
    assert.equal(rd.needsFix({ id, level: 4 }, new Map([[id, st(id, 'skip')]])), false);
    assert.equal(rd.needsFix({ id, level: 4 }, new Map()), false);
    assert.equal(rd.needsFix({ id, level: 4 }, new Map([[id, st(id, 'fail')]])), true);
    const f = rd.fixItem(id, { reason: 'why' });
    assert.equal(f.what, 'why'); assert.ok(f.change && f.help.length > 30);
  }
});

test('not applicable: an unfiltered run without app.services has no C11-C14 rows, touches no docker and keeps the level', async () => {
  const r = mkRepo({ app: { start: ['node', 'server.mjs'], ready: { url: 'http://localhost:3000/', timeout_s: 5 } } });
  try {
    const out = await rd.runChecks(r.ctx);
    assert.ok(out.length >= 5);
    assert.ok(!out.some((x) => ['C11', 'C12', 'C13', 'C14'].includes(x.id)), 'no infra rows');
    assert.equal(r.fake.calls.length, 0, 'docker is never touched');
    assert.equal(rd.computeLevel(out), rd.computeLevel(out.filter((x) => !['C11', 'C12', 'C13', 'C14'].includes(x.id))));
    const asked = await rd.runChecks(r.ctx, { only: ['C11', 'C12', 'C13', 'C14'] });
    assert.deepEqual(asked.map((x) => x.status), ['skip', 'skip', 'skip', 'skip']);
  } finally { r.cleanup(); }
});

test('C11: passes with Docker up and images present; the fix path names prepare', async () => {
  const r = mkRepo({ app: APP() });
  try { const o = await only(r, 'C11'); assert.equal(o.C11.status, 'pass'); } finally { r.cleanup(); }
  const bad = mkRepo({ app: APP(), docker: { images: [] } });
  try {
    const o = await only(bad, 'C11');
    assert.equal(o.C11.status, 'fail'); assert.match(o.C11.reason, /image not present.*postgres/);
    assert.match(rd.fixItem('C11', o.C11).help, /deliver prepare/);
    assert.ok(!o.C11.reason.includes('\n'));
  } finally { bad.cleanup(); }
});

test('C11: an unreachable Docker daemon is a failure with a reason, never a crash', async () => {
  const r = mkRepo({ app: APP(), docker: { daemonDown: true } });
  try { const o = await only(r, 'C11'); assert.equal(o.C11.status, 'fail'); assert.match(o.C11.reason, /daemon is not reachable/); } finally { r.cleanup(); }
  const t = mkRepo({ app: APP() });
  t.ctx.docker = async () => { throw new Error('spawn docker ENOENT'); };
  try { const o = await only(t, 'C11'); assert.equal(o.C11.status, 'fail'); assert.match(o.C11.reason, /not reachable/); } finally { t.cleanup(); }
});

test('C12: an idempotent migration passes; it ran twice as the owner and the scratch containers are removed', async () => {
  const r = mkRepo({ app: APP() });
  try {
    const o = await only(r, 'C12');
    assert.equal(o.C12.status, 'pass', o.C12.reason);
    assert.ok(r.fake.calls.some((x) => x.argv[0] === 'run'));
    noContainers(r);
  } finally { r.cleanup(); }
});

test('C12: a non-idempotent migration fails on the second run and says so', async () => {
  const r = mkRepo({ app: APP(), files: { 'migrate.mjs': MIGRATE_ONCE } });
  try {
    const o = await only(r, 'C12');
    assert.equal(o.C12.status, 'fail');
    assert.match(o.C12.reason, /not idempotent: the second run failed/);
    assert.ok(!o.C12.reason.includes('\n'));
    noContainers(r);
  } finally { r.cleanup(); }
});

test('C12: an unlisted extension fails, and the fix line says to list it in config', async () => {
  const r = mkRepo({ app: APP(), files: { 'migrate.mjs': MIGRATE_EXT } });
  try {
    const o = await only(r, 'C12');
    assert.equal(o.C12.status, 'fail');
    assert.match(o.C12.reason, /extension that is not listed in app\.services\.postgres\.extensions/);
    assert.match(rd.fixItem('C12', o.C12).help, /list the extension in app\.services\.postgres\.extensions/);
    noContainers(r);
  } finally { r.cleanup(); }
});

test('C12: postgres without app.migrate fails; redis only is skipped; Docker down is a failure not a crash', async () => {
  const r = mkRepo({ app: APP({ migrate: undefined }) });
  try { const o = await only(r, 'C12'); assert.equal(o.C12.status, 'fail'); assert.match(o.C12.reason, /app\.migrate is not set/); } finally { r.cleanup(); }
  const redis = mkRepo({ app: { services: { redis: { image: RD_, version: '7' } }, processes: [{ name: 'api', start: ['node', 'server.mjs'], ready: { url: 'http://127.0.0.1:{port}/' } }] } });
  try { assert.equal((await only(redis, 'C12')).C12.status, 'skip'); } finally { redis.cleanup(); }
  const down = mkRepo({ app: APP(), docker: { daemonDown: true } });
  try { const o = await only(down, 'C12'); assert.equal(o.C12.status, 'fail'); assert.match(o.C12.reason, /scratch services could not be provisioned/); } finally { down.cleanup(); }
});

test('C13: literal ports in start argv fail; placeholders and env-read ports pass', () => {
  const bad = [['node', 'x.js', '--port', '3000'], ['node', 'x.js', '--port=3000'], ['node', 'x.js', '-p', '3000'], ['node', 'x.js', '-p3000'], ['srv', '--listen', ':8080'],
    ['srv', '--listen', '0.0.0.0:8080'], ['env', 'PORT=3000', 'node', 'x.js'], ['node', 'x.js', 'http://localhost:4000/api'], ['srv', '--bind=127.0.0.1:9000']];
  for (const argv of bad) assert.ok(ic.literalPortIn(argv) >= 0, argv.join(' '));
  const good = [['node', 'x.js'], ['node', 'x.js', '--port', '{port}'], ['node', 'x.js', '--port={port}'], ['srv', '--listen', '127.0.0.1:{port}'], ['node', 'x.js', '--port', '0'], ['node', '--max-old-space-size=512', 'x.js'], ['npm', 'run', 'dev', '--', '--host', '127.0.0.1']];
  for (const argv of good) assert.equal(ic.literalPortIn(argv), -1, argv.join(' '));
});

test('C13: names the offending process; legacy app.start with services is a config error; no start is a skip', async () => {
  const procs = [{ name: 'api', start: ['node', 'server.mjs', '--port', '3000'], ready: { url: 'http://127.0.0.1:{port}/' } }];
  const r = mkRepo({ app: APP({ processes: procs }) });
  try { const o = await only(r, 'C13'); assert.equal(o.C13.status, 'fail'); assert.match(o.C13.reason, /process "api" start element 3/); assert.match(rd.fixItem('C13', o.C13).help, /PORT environment variable|\{port\}/); } finally { r.cleanup(); }
  const ok = mkRepo({ app: APP() });
  try { assert.equal((await only(ok, 'C13')).C13.status, 'pass'); } finally { ok.cleanup(); }
  // final review m-6: services with the legacy app.start is now a config error (C1 fails on it; no readiness repo can be made)
  const { parseConfig } = await import(path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib', 'config.mjs'));
  const legacy = parseConfig({ app: { services: { postgres: { image: PG, version: '17' } }, start: ['node', 'server.mjs', '-p', '3000'], base_url: 'http://localhost:3000', ready: { url: 'http://localhost:3000/', timeout_s: 5 } } });
  assert.ok(legacy.errors.some((e) => /app\.start and app\.services cannot both be set/.test(e)), legacy.errors.join('; '));
});

test('C14: the app reaches ready with the services and without outside credentials; everything is cleaned up', async () => {
  const r = mkRepo({ app: APP() });
  process.env.AWS_SECRET_ACCESS_KEY = 'leak-check';
  try {
    const o = await only(r, 'C14');
    assert.equal(o.C14.status, 'pass', o.C14.reason);
    noContainers(r);
  } finally { delete process.env.AWS_SECRET_ACCESS_KEY; r.cleanup(); }
});

test('C14: a process that never becomes ready fails with a one-line reason; a seed and migrate failure fail too', async () => {
  const dead = mkRepo({ app: APP({ processes: [{ name: 'api', start: ['node', '-e', 'console.error("boom: S3 endpoint unreachable");process.exit(1)'], ready: { url: 'http://127.0.0.1:{port}/', timeout_s: 1 } }] }) });
  try {
    const o = await only(dead, 'C14');
    assert.equal(o.C14.status, 'fail'); assert.match(o.C14.reason, /process "api" did not become ready within 1s/); assert.ok(!o.C14.reason.includes('\n'));
    assert.match(rd.fixItem('C14', o.C14).help, /stubs/);
    noContainers(dead);
  } finally { dead.cleanup(); }
  const mig = mkRepo({ app: APP(), files: { 'migrate.mjs': 'process.exit(1)\n' } });
  try { const o = await only(mig, 'C14'); assert.equal(o.C14.status, 'fail'); assert.match(o.C14.reason, /app\.migrate/); noContainers(mig); } finally { mig.cleanup(); }
});

test('runChecks: with services configured a full infra run reports C11-C14; a failing C11 stops C12 and C14 from running', async () => {
  const r = mkRepo({ app: APP() });
  try {
    const out = await rd.runChecks(r.ctx, { only: ['C11', 'C12', 'C13', 'C14'] });
    assert.deepEqual(out.map((x) => [x.id, x.status]), [['C11', 'pass'], ['C12', 'pass'], ['C13', 'pass'], ['C14', 'pass']]);
  } finally { r.cleanup(); }
  const d = mkRepo({ app: APP(), docker: { daemonDown: true } });
  try {
    const out = Object.fromEntries((await rd.runChecks(d.ctx, { only: ['C11', 'C12', 'C13', 'C14'] })).map((x) => [x.id, x]));
    assert.equal(out.C11.status, 'fail'); assert.equal(out.C12.status, 'fail'); assert.match(out.C12.reason, /not run: C11 failed/); assert.equal(out.C13.status, 'pass'); assert.equal(out.C14.status, 'fail');
  } finally { d.cleanup(); }
});

// ---- level with services (controller ruling #1, #2) ----
const SVC = { services: true, processes: true };
const row = (ids, status) => ids.map((id) => st(id, status));
test('computeLevel with services: C1-C5 + C11-C14 pass and C6-C8, C10 skip is level 4', () => {
  const rs = [...row(['C1', 'C2', 'C3', 'C4', 'C5', 'C11', 'C12', 'C13', 'C14'], 'pass'), ...row(['C6', 'C7', 'C8', 'C10'], 'skip')];
  assert.equal(rd.computeLevel(rs, SVC), 4);
  assert.equal(rd.computeLevel(rs, { services: true }), 3, 'without processes C6-C8 cannot be skipped');
  assert.equal(rd.computeLevel(rs), 3, 'no services option: C6-C8 skip still blocks, as before');
});
test('computeLevel with services: any C11-C14 that is not pass (fail, unstable, skip, missing) gives level 3', () => {
  const full = [...row(['C1', 'C2', 'C3', 'C4', 'C5', 'C11', 'C12', 'C13', 'C14'], 'pass'), ...row(['C6', 'C7', 'C8', 'C10'], 'skip')];
  for (const id of ['C11', 'C12', 'C13', 'C14']) {
    for (const status of ['fail', 'unstable', 'skip']) {
      if (id === 'C12' && status === 'skip') continue; // no postgres: not applicable
      assert.equal(rd.computeLevel(full.map((r) => (r.id === id ? st(id, status) : r)), SVC), 3, `${id} ${status}`);
    }
    assert.equal(rd.computeLevel(full.filter((r) => r.id !== id), SVC), 3, `${id} missing`);
  }
  assert.equal(rd.computeLevel(full.map((r) => (r.id === 'C12' ? st('C12', 'skip') : r)), SVC), 4, 'redis-only C12 skip is fine');
});

// ---- readiness lock and cleanup (ruling #3) ----
test('the run id is recorded before any container exists, and the cleanup is registered and then released', async () => {
  const r = mkRepo({ app: APP() });
  const regs = []; let unregistered = 0;
  r.ctx.registerCleanup = (fn) => { regs.push(fn); return () => { unregistered++; }; };
  try {
    const o = await only(r, 'C12');
    assert.equal(o.C12.status, 'pass', o.C12.reason);
    assert.ok(r.recorded.length >= 1 && r.recorded.every(([id, n]) => /^readiness-[0-9a-f]{12}$/.test(id) && n === 0), 'recorded while no container existed');
    assert.equal(regs.length, r.recorded.length); assert.equal(unregistered, regs.length);
  } finally { r.cleanup(); }
});
test('without the recordRunId seam C12 and C14 refuse (fail) and start nothing', async () => {
  const r = mkRepo({ app: APP() });
  delete r.ctx.recordRunId;
  try {
    const o = await only(r, 'C12', 'C14');
    for (const id of ['C12', 'C14']) { assert.equal(o[id].status, 'fail'); assert.match(o[id].reason, /recordRunId/); }
    assert.ok(!r.fake.calls.some((x) => x.argv[0] === 'run'));
  } finally { r.cleanup(); }
});
test('labelCleanup removes only containers labeled with the run id, synchronously', () => {
  const calls = [];
  const spawn = (bin, args) => { calls.push([bin, ...args]); return { stdout: args[0] === 'ps' ? 'aaaaaaaaaaaa\nnot-an-id\nbbbbbbbbbbbb\n' : '' }; };
  ic.labelCleanup('readiness-abc', spawn)();
  assert.deepEqual(calls[0], ['docker', 'ps', '-aq', '--filter', 'label=factory.run=readiness-abc']);
  assert.deepEqual(calls[1], ['docker', 'rm', '-f', '-v', 'aaaaaaaaaaaa', 'bbbbbbbbbbbb']);
  const none = []; ic.labelCleanup('readiness-abc', (b, a) => { none.push(a[0]); return { stdout: '' }; })();
  assert.deepEqual(none, ['ps']);
});
test('a docker sweep spares a run id the readiness lock records, and removes it after release', async () => {
  const { acquire } = await import(path.join(SK, 'lock.mjs'));
  const { dockerSweep } = await import(path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'factory.mjs'));
  const fh = tmpDir('rd-lock-');
  const fake = createFakeDocker({});
  const { homeTag } = await import(path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib', 'services.mjs'));
  const id = fake.add({ labels: { 'factory.run': 'readiness-abcdef012345', 'factory.home': homeTag(fh) } });
  const lock = acquire('o__r-readiness', { home: fh, register: () => () => {} });
  lock.recordRunId('readiness-abcdef012345');
  const ctx = { policy: { app: { services: {} } }, deps: { docker: fake.docker }, fh, key: 'o__r', out: () => {} };
  try {
    await dockerSweep(ctx);
    assert.ok(fake.containers.has(id), 'spared while the readiness lock records it');
    lock.release();
    await dockerSweep(ctx);
    assert.ok(!fake.containers.has(id), 'removed after release');
  } finally { lock.release(); fs.rmSync(fh, { recursive: true, force: true }); }
});

// ---- private home, final failures, applicability (rulings #4, #8, #9) ----
test('C12 and C14 run builder commands with a private HOME and TMPDIR (the fixture exits 4/1 otherwise)', async () => {
  const r = mkRepo({ app: APP() });
  try { const o = await only(r, 'C12', 'C14'); assert.equal(o.C12.status, 'pass', o.C12.reason); assert.equal(o.C14.status, 'pass', o.C14.reason); } finally { r.cleanup(); }
});
test('C14 wording claims only what it proves: env_example values, no credentials, network not tested', () => {
  const f = rd.fixItem('C14', { reason: 'x' });
  assert.match(f.help, /only the values in app\.env_example/); assert.match(f.help, /Outbound network is not tested here/);
  assert.ok(!/no outbound network at startup/i.test(f.help));
});
test('C14: a port already in use is final: not retried (one attempt, no unstable)', async () => {
  const net = await import('node:net');
  const srv = net.createServer(); await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const busy = srv.address().port;
  const r = mkRepo({ app: APP() });
  r.ctx.allocatePort = async () => busy;
  try {
    const o = await only(r, 'C14');
    assert.equal(o.C14.status, 'fail'); assert.match(o.C14.reason, /already in use/);
    assert.equal(r.recorded.length, 1, 'one attempt only');
  } finally { srv.close(); r.cleanup(); }
});
test('C12 not applicable (redis only) reports skip even when Docker is down', async () => {
  const redisOnly = { services: { redis: { image: RD_, version: '7' } }, processes: [{ name: 'api', start: ['node', 'server.mjs'], ready: { url: 'http://127.0.0.1:{port}/' } }] };
  const r = mkRepo({ app: redisOnly, docker: { daemonDown: true } });
  try { const out = await rd.runChecks(r.ctx, { only: ['C11', 'C12'] }); assert.deepEqual(out.map((x) => [x.id, x.status]), [['C11', 'fail'], ['C12', 'skip']]); } finally { r.cleanup(); }
});

// ---- C13 minors (ruling #6) ----
test('C13: whitespace-joined elements are split; \\w*PORT= and --x.port=N / -Dx.port=N are literal ports', () => {
  for (const argv of [['sh', '-c', 'next dev -p 3000'], ['sh', '-c', 'node x.js --port=8080'], ['HTTP_PORT=8080', 'node'], ['java', '-Dserver.port=8080', '-jar', 'a.jar'], ['app', '--server.port=8080'], ['sh', '-c', 'PORT=3000 node x.js']]) assert.ok(ic.literalPortIn(argv) >= 0, argv.join(' '));
  for (const argv of [['sh', '-c', 'next dev -p {port}'], ['java', '-Dserver.port={port}', '-jar', 'a.jar'], ['node', '--max-old-space-size=512', 'x.js'], ['sh', '-c', 'node x.js']]) assert.equal(ic.literalPortIn(argv), -1, argv.join(' '));
  assert.doesNotMatch(rd.fixItem('C13', {}).help, /^Remove the literal port from the start argument list: read/);
});
