// Phase 1c Task 6: `deliver prepare` (the only place images are pulled) and the startup sweep of leftover labeled containers.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { REPO, tmpDir } from './helpers.mjs';
import { createFakeDocker } from '../fixtures/fake-docker.mjs';

const SK = path.join(REPO, 'skills', 'delivery-orchestrator');
const svc = await import(path.join(SK, 'core', 'scripts', 'lib', 'services.mjs'));
const PG = `postgres@sha256:${'a'.repeat(64)}`;
const RD = `redis@sha256:${'b'.repeat(64)}`;
const config = { app: { services: { postgres: { image: PG, version: '17' }, redis: { image: RD, version: '7' } } } };
const verbs = (f, ...v) => f.calls.filter((c) => c.argv[0] === v[0] && (v[1] === undefined || c.argv[1] === v[1]));

// ---- prepareImages ----------------------------------------------------------------------------------------------------------
test('prepare: pulls what is missing, reports what is present, and a second run pulls nothing', async () => {
  const f = createFakeDocker({ images: [PG] });
  const r1 = await svc.prepareImages({ config, docker: f.docker });
  assert.deepEqual(r1, { pulled: [RD], present: [PG] });
  assert.deepEqual(verbs(f, 'pull').map((c) => c.argv), [['pull', RD]]);
  const r2 = await svc.prepareImages({ config, docker: f.docker });
  assert.deepEqual(r2, { pulled: [], present: [PG, RD] });
  assert.equal(verbs(f, 'pull').length, 1, 'idempotent: no second pull');
});
test('prepare: an image present locally is never pulled', async () => {
  const f = createFakeDocker({ images: [PG, RD] });
  assert.deepEqual(await svc.prepareImages({ config, docker: f.docker }), { pulled: [], present: [PG, RD] });
  assert.equal(verbs(f, 'pull').length, 0);
});
test('prepare: a digest mismatch after the pull is an error', async () => {
  const f = createFakeDocker({ pullDigest: 'c'.repeat(64) });
  await assert.rejects(svc.prepareImages({ config, docker: f.docker }), (e) => e instanceof svc.InfraFault && /digest/i.test(e.message) && e.message.includes(PG));
});
test('prepare: a pull failure is an InfraFault naming the image', async () => {
  const f = createFakeDocker({ pullFails: [RD], images: [PG] });
  await assert.rejects(svc.prepareImages({ config, docker: f.docker }), (e) => e instanceof svc.InfraFault && e.message.includes(RD));
});
test('prepare: a tag-form image from a builder-supplied config is refused before any docker call', async () => {
  const f = createFakeDocker();
  await assert.rejects(svc.prepareImages({ config: { app: { services: { postgres: { image: 'postgres:17' } } } }, docker: f.docker }), /digest/);
  assert.equal(f.calls.length, 0);
});
test('prepare: a config without services pulls nothing', async () => {
  const f = createFakeDocker();
  assert.deepEqual(await svc.prepareImages({ config: { app: { services: null } }, docker: f.docker }), { pulled: [], present: [] });
  assert.equal(f.calls.length, 0);
});

// ---- startupSweep -----------------------------------------------------------------------------------------------------------
test('sweep: removes labeled leftovers, leaves an unlabeled container alone, skips a live run', async () => {
  const f = createFakeDocker();
  const dead = f.add({ labels: { 'factory.run': 'run-dead' }, image: PG });
  const dead2 = f.add({ labels: { 'factory.run': 'run-dead' }, image: RD, status: 'exited' });
  const live = f.add({ labels: { 'factory.run': 'run-live' }, image: PG });
  const mine = f.add({ labels: {}, image: 'postgres@sha256:' + 'd'.repeat(64) });  // someone's own long-running container
  const mine2 = f.add({ labels: { 'com.docker.compose.project': 'x' }, image: RD });
  f.volumes.set('v-dead', { 'factory.run': 'run-dead' }); f.volumes.set('v-live', { 'factory.run': 'run-live' }); f.volumes.set('v-mine', { other: '1' });
  const r = await svc.startupSweep({ docker: f.docker, isLive: (id) => id === 'run-live' });
  assert.deepEqual(r.removed.sort(), [dead.slice(0, 12), dead2.slice(0, 12), 'volume:v-dead'].sort());
  assert.deepEqual(r.skipped.sort(), [live.slice(0, 12), 'v-live'].sort());
  assert.deepEqual([...f.containers.keys()].sort(), [live, mine, mine2].sort());
  assert.deepEqual([...f.volumes.keys()].sort(), ['v-live', 'v-mine']);
  for (const c of f.calls) if (c.argv[0] === 'rm') for (const a of c.argv.slice(1)) assert.ok(!a.startsWith(mine.slice(0, 12)) && !a.startsWith(mine2.slice(0, 12)));
});
test('sweep: only ever asks docker for labeled objects', async () => {
  const f = createFakeDocker();
  await svc.startupSweep({ docker: f.docker, isLive: () => false });
  for (const c of f.calls) assert.ok(c.argv.includes('label=factory.run') || c.argv[0] === 'rm', JSON.stringify(c.argv));
});
test('sweep: a daemon failure is an InfraFault; a removal failure is reported after the others were removed', async () => {
  await assert.rejects(svc.startupSweep({ docker: createFakeDocker({ daemonDown: true }).docker, isLive: () => false }), svc.InfraFault);
  const f = createFakeDocker();
  const a = f.add({ labels: { 'factory.run': 'r1' } }); const b = f.add({ labels: { 'factory.run': 'r1' } });
  f.cfg.rmFails.add(a);
  await assert.rejects(svc.startupSweep({ docker: f.docker, isLive: () => false }), svc.InfraFault);
  assert.ok(!f.containers.has(b));
});
test('sweep: a label value that is not a run id is skipped, never removed', async () => {
  const f = createFakeDocker();
  const odd = f.add({ labels: { 'factory.run': '../x y' } });
  const r = await svc.startupSweep({ docker: f.docker, isLive: () => false });
  assert.deepEqual(r, { removed: [], skipped: [odd.slice(0, 12)] });
  assert.ok(f.containers.has(odd));
});

// ---- driver wiring ----------------------------------------------------------------------------------------------------------
const fac = await import(path.join(SK, 'core', 'scripts', 'factory.mjs'));
const ctxFor = (services, docker, home = tmpDir('sweep-home-')) => {
  const out = []; return { out: (l) => out.push(l), lines: out, key: 'o__r', fh: home, policy: { app: { services } }, deps: { docker } };
};
test('driver sweep: no services configured => no docker call at all', async () => {
  const f = createFakeDocker(); const ctx = ctxFor(null, f.docker);
  await fac.dockerSweep(ctx);
  assert.equal(f.calls.length, 0);
});
test('driver sweep: removes leftovers and keeps unlabeled containers when no other driver is live', async () => {
  const f = createFakeDocker(); const ctx = ctxFor(config.app.services, f.docker);
  const dead = f.add({ labels: { 'factory.run': 'old' } }); const mine = f.add({});
  await fac.dockerSweep(ctx);
  assert.ok(!f.containers.has(dead)); assert.ok(f.containers.has(mine));
});
test('driver sweep: another repo\'s live driver lock makes every labeled container live (run ids are not in the lock yet)', async () => {
  const f = createFakeDocker(); const home = tmpDir('sweep-home-');
  fs.mkdirSync(path.join(home, 'locks'), { recursive: true, mode: 0o700 });
  const lock = await import(path.join(SK, 'core', 'scripts', 'lib', 'lock.mjs'));
  const h = lock.acquire('p__q', { home }); // this process is the live holder
  try {
    const ctx = ctxFor(config.app.services, f.docker, home);
    const other = f.add({ labels: { 'factory.run': 'theirs' } });
    await fac.dockerSweep(ctx);
    assert.ok(f.containers.has(other));
  } finally { h.release(); }
});
test('driver sweep: an unreachable docker warns once and does not throw', async () => {
  const f = createFakeDocker({ daemonDown: true }); const ctx = ctxFor(config.app.services, f.docker);
  await fac.dockerSweep(ctx);
  assert.equal(ctx.lines.filter((l) => /^warning:/.test(l)).length, 1);
});

// ---- deliver prepare (CLI) --------------------------------------------------------------------------------------------------
const DELIVER = path.join(SK, 'core', 'scripts', 'deliver.mjs');
const FAKE_GH = path.join(REPO, 'tests', 'validation', 'fixtures-gh', 'gh.mjs');
const sh = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
// A work clone with an origin, a fake gh and a fake `docker` shell script on PATH. mode: 'present' (every image is local) | 'down'.
function cliRepo({ cfg, docker = 'present' } = {}) {
  const root = tmpDir('prep-');
  const origin = path.join(root, 'origin.git'), work = path.join(root, 'work'), bin = path.join(root, 'bin'), home = path.join(root, 'fhome');
  fs.mkdirSync(bin);
  fs.copyFileSync(FAKE_GH, path.join(bin, 'gh.mjs'));
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec node "${path.join(bin, 'gh.mjs')}" "$@"\n`, { mode: 0o755 });
  const dockerBody = docker === 'down'
    ? 'echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2; exit 1'
    : 'case "$1" in version) echo 27.0.0;; image) for a; do last="$a"; done; echo "[\\"$last\\"]";; *) echo "unexpected: $*" >&2; exit 1;; esac';
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\n${dockerBody}\n`, { mode: 0o755 });
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, work);
  sh(work, 'config', 'user.email', 't@x'); sh(work, 'config', 'user.name', 't');
  sh(work, 'config', `url.${origin}.insteadOf`, 'git@github.com:o/r.git');
  sh(work, 'remote', 'set-url', 'origin', 'git@github.com:o/r.git');
  fs.mkdirSync(path.join(work, '.product'));
  fs.writeFileSync(path.join(work, '.product/delivery.json'), JSON.stringify(cfg));
  fs.writeFileSync(path.join(work, 'README.md'), 'hi\n');
  sh(work, 'checkout', '-q', '-b', 'main'); sh(work, 'add', '-A'); sh(work, 'commit', '-q', '-m', 'init'); sh(work, 'push', '-q', '-u', 'origin', 'main');
  const state = path.join(root, 'gh.json');
  fs.writeFileSync(state, JSON.stringify({ origin, prs: [], calls: [] }));
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_GH_STATE: state, SKILL_RUNLOG: 'off', FACTORY_HOME: home };
  const d = (...a) => { const r = spawnSync('node', [DELIVER, ...a, '--dir', work], { encoding: 'utf8', env }); return { code: r.status, out: r.stdout, err: r.stderr }; };
  return { root, d };
}
test('deliver prepare: images present locally are listed and nothing is pulled (exit 0)', () => {
  const r = cliRepo({ cfg: config });
  const x = r.d('prepare');
  assert.equal(x.code, 0, x.out + x.err);
  assert.match(x.out, new RegExp(`present.*${PG}`)); assert.match(x.out, new RegExp(`present.*${RD}`));
  assert.doesNotMatch(x.out, /pulled/);
  fs.rmSync(r.root, { recursive: true, force: true });
});
test('deliver prepare: no app.services is exit 2 with a clear message', () => {
  const r = cliRepo({ cfg: { app: {} } });
  const x = r.d('prepare');
  assert.equal(x.code, 2, x.out + x.err);
  assert.match(x.out + x.err, /app\.services/);
  fs.rmSync(r.root, { recursive: true, force: true });
});
test('deliver prepare: an unreachable Docker daemon is exit 2 with a hint to start Docker', () => {
  const r = cliRepo({ cfg: config, docker: 'down' });
  const x = r.d('prepare');
  assert.equal(x.code, 2, x.out + x.err);
  assert.match(x.out + x.err, /start Docker/i);
  fs.rmSync(r.root, { recursive: true, force: true });
});
test('deliver help documents prepare', () => {
  const x = spawnSync('node', [DELIVER, 'help'], { encoding: 'utf8' });
  assert.match(x.stdout, /prepare/);
});
