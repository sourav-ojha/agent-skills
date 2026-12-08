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
// I-4: every object a driver makes carries factory.home (a hash of its FACTORY_HOME); TAG is this file's own home for the direct calls
const TAG = 'a1b2c3d4e5f60718';
const own = (run, tag = TAG) => ({ 'factory.run': run, 'factory.home': tag });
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
  const dead = f.add({ labels: own('run-dead'), image: PG });
  const dead2 = f.add({ labels: own('run-dead'), image: RD, status: 'exited' });
  const live = f.add({ labels: own('run-live'), image: PG });
  const mine = f.add({ labels: {}, image: 'postgres@sha256:' + 'd'.repeat(64) });  // someone's own long-running container
  const mine2 = f.add({ labels: { 'com.docker.compose.project': 'x' }, image: RD });
  f.volumes.set('v-dead', own('run-dead')); f.volumes.set('v-live', own('run-live')); f.volumes.set('v-mine', { other: '1' });
  const r = await svc.startupSweep({ home: TAG, docker: f.docker, isLive: (id) => id === 'run-live' });
  assert.deepEqual(r.removed.sort(), [dead.slice(0, 12), dead2.slice(0, 12), 'volume:v-dead'].sort());
  assert.deepEqual(r.skipped.sort(), [live.slice(0, 12), 'v-live'].sort());
  assert.deepEqual([...f.containers.keys()].sort(), [live, mine, mine2].sort());
  assert.deepEqual([...f.volumes.keys()].sort(), ['v-live', 'v-mine']);
  for (const c of f.calls) if (c.argv[0] === 'rm') for (const a of c.argv.slice(1)) assert.ok(!a.startsWith(mine.slice(0, 12)) && !a.startsWith(mine2.slice(0, 12)));
});
test('sweep: only ever asks docker for labeled objects', async () => {
  const f = createFakeDocker();
  await svc.startupSweep({ home: TAG, docker: f.docker, isLive: () => false });
  for (const c of f.calls) assert.ok(c.argv.includes('label=factory.run') || c.argv[0] === 'rm', JSON.stringify(c.argv));
});
test('sweep: a daemon failure is an InfraFault; a removal failure is reported after the others were removed', async () => {
  await assert.rejects(svc.startupSweep({ home: TAG, docker: createFakeDocker({ daemonDown: true }).docker, isLive: () => false }), svc.InfraFault);
  const f = createFakeDocker();
  const a = f.add({ labels: own('r1') }); const b = f.add({ labels: own('r1') });
  f.cfg.rmFails.add(a);
  await assert.rejects(svc.startupSweep({ home: TAG, docker: f.docker, isLive: () => false }), svc.InfraFault);
  assert.ok(!f.containers.has(b));
});
test('sweep: a label value that is not a run id is never removed (listed as legacy, so the run refuses)', async () => {
  const f = createFakeDocker();
  const odd = f.add({ labels: own('../x y') });
  const r = await svc.startupSweep({ home: TAG, docker: f.docker, isLive: () => false });
  assert.deepEqual(r, { removed: [], skipped: [], legacy: [odd.slice(0, 12)] });
  // a label value with a space cannot shift the columns into this home's tag: another home's, skipped
  const g = createFakeDocker();
  const shifted = g.add({ labels: { 'factory.run': `run-x ${TAG}`, 'factory.home': 'zz' } });
  const r2 = await svc.startupSweep({ home: TAG, docker: g.docker, isLive: () => false });
  assert.deepEqual(r2, { removed: [], skipped: [shifted.slice(0, 12)], legacy: [] });
  assert.ok(f.containers.has(odd));
});

test('sweep (N-1): a factory.run value with a space and no factory.home is never removed, even if it embeds this home\'s tag', async () => {
  const f = createFakeDocker();
  const crafted = f.add({ labels: { 'factory.run': `run-x ${TAG}` } }); // renders like "<id> run-x <tag>" in a space-split format
  const tabbed = f.add({ labels: { 'factory.run': `run-y\t${TAG}` } });
  f.volumes.set('v-crafted', { 'factory.run': `run-z ${TAG}` });
  const r = await svc.startupSweep({ home: TAG, docker: f.docker, isLive: () => false });
  assert.deepEqual(r.removed, []);
  assert.deepEqual(r.legacy.sort(), [crafted.slice(0, 12), tabbed.slice(0, 12), 'v-crafted'].sort());
  assert.ok(f.containers.has(crafted) && f.containers.has(tabbed) && f.volumes.has('v-crafted'));
});

test('sweep (I-4): another FACTORY_HOME\'s objects are skipped; objects without factory.home are listed as legacy and never removed', async () => {
  const f = createFakeDocker();
  const mineDead = f.add({ labels: own('run-dead') });
  const theirs = f.add({ labels: own('run-dead', 'ffffffffffffffff') });
  const legacy = f.add({ labels: { 'factory.run': 'run-old' } });
  f.volumes.set('v-legacy', { 'factory.run': 'run-old' }); f.volumes.set('v-theirs', own('run-x', 'ffffffffffffffff'));
  const r = await svc.startupSweep({ home: TAG, docker: f.docker, isLive: () => false });
  assert.deepEqual(r.removed, [mineDead.slice(0, 12)]);
  assert.deepEqual(r.legacy.sort(), [legacy.slice(0, 12), 'v-legacy'].sort());
  assert.ok(f.containers.has(theirs) && f.containers.has(legacy));
  assert.ok(f.volumes.has('v-legacy') && f.volumes.has('v-theirs'));
  await assert.rejects(svc.startupSweep({ docker: f.docker, isLive: () => false }), /home tag required/);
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
  const dead = f.add({ labels: own('old', svc.homeTag(ctx.fh)) }); const mine = f.add({});
  await fac.dockerSweep(ctx);
  assert.ok(!f.containers.has(dead)); assert.ok(f.containers.has(mine));
});
test('driver sweep (R14): another repo\'s live lock spares exactly the run ids it records; other labeled containers go', async () => {
  const f = createFakeDocker(); const home = tmpDir('sweep-home-');
  fs.mkdirSync(path.join(home, 'locks'), { recursive: true, mode: 0o700 });
  const lock = await import(path.join(SK, 'core', 'scripts', 'lib', 'lock.mjs'));
  const h = lock.acquire('p__q', { home }); // this process is the live holder
  try {
    h.recordRunId('theirs');
    assert.deepEqual(lock.inspect('p__q', { home }).runIds, ['theirs']);
    const ctx = ctxFor(config.app.services, f.docker, home);
    const t = svc.homeTag(home);
    const other = f.add({ labels: own('theirs', t) });
    const prefix = f.add({ labels: own('theirs2', t) }); // not an exact match
    const dead = f.add({ labels: own('old', t) });
    await fac.dockerSweep(ctx);
    assert.ok(f.containers.has(other), 'recorded run id: live');
    assert.ok(!f.containers.has(prefix), 'a prefix is not a match');
    assert.ok(!f.containers.has(dead), 'unrecorded run id: removed');
  } finally { h.release(); }
});
test('lock (R14): recordRunId validates its argument and a takeover drops the dead holder\'s run ids', async () => {
  const lock = await import(path.join(SK, 'core', 'scripts', 'lib', 'lock.mjs'));
  const home = tmpDir('sweep-home-');
  const h = lock.acquire('p__q', { home });
  assert.throws(() => h.recordRunId('../x'), /invalid run id/);
  assert.throws(() => h.recordRunId(''), /invalid run id/);
  h.recordRunId('r1'); h.recordRunId('r1'); h.recordRunId('r2');
  assert.deepEqual(lock.inspect('p__q', { home }).runIds, ['r1', 'r2']);
  const doc = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  assert.ok(lock.validLock(doc));
  assert.equal(lock.validLock({ ...doc, run_ids: ['bad id'] }), false);
  h.release();
});
test('driver sweep (I-4): a labeled container without factory.home refuses the run (never removed); another home\'s is left alone', async () => {
  const f = createFakeDocker(); const ctx = ctxFor(config.app.services, f.docker);
  const other = f.add({ labels: own('old', 'ffffffffffffffff') });
  const legacy = f.add({ labels: { 'factory.run': 'old' } });
  await assert.rejects(fac.dockerSweep(ctx), (e) => /no factory\.home label/.test(e.message) && /docker rm -f -v/.test(e.fix ?? ''));
  assert.ok(f.containers.has(legacy) && f.containers.has(other));
  assert.ok(!f.calls.some((c) => c.argv[0] === 'rm'));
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
  // A stateful fake docker client: `absent` images are missing until a pull succeeds; `mismatch` pulls a different digest;
  // `pullfail` fails the pull; `present` has every image already. State lives in $DOCKER_STATE (one file per image).
  const dockerBody = docker === 'down'
    ? 'echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2; exit 1'
    : `st="${path.join(root, 'dstate')}"; mkdir -p "$st"; mode=${docker}
last=""; for a; do last="$a"; done; f="$st/$(echo "$last" | tr '/@:' '___')"
case "$1" in
  version) echo 27.0.0;;
  image) if [ "$mode" = present ]; then echo "[\\"$last\\"]"; elif [ -f "$f" ]; then cat "$f"; else echo "Error response from daemon: No such image: $last" >&2; exit 1; fi;;
  pull) echo "pull $last" >> "$st/pulls"; if [ "$mode" = pullfail ]; then echo "pull access denied for $last" >&2; exit 1; fi
        if [ "$mode" = mismatch ]; then echo "[\\"\${last%@*}@sha256:$(printf 'c%.0s' $(seq 64))\\"]" > "$f"; else echo "[\\"$last\\"]" > "$f"; fi; echo "Digest: $last";;
  *) echo "unexpected: $*" >&2; exit 1;;
esac`;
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
  return { root, d, pulls: () => { try { return fs.readFileSync(path.join(root, 'dstate', 'pulls'), 'utf8').trim().split('\n'); } catch { return []; } } };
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
test('deliver prepare: absent images are pulled, listed as pulled, and a second run pulls nothing', () => {
  const r = cliRepo({ cfg: config, docker: 'absent' });
  const x = r.d('prepare');
  assert.equal(x.code, 0, x.out + x.err);
  assert.match(x.out, new RegExp(`pulled\\s+${PG}`)); assert.match(x.out, new RegExp(`pulled\\s+${RD}`));
  assert.equal(r.pulls().length, 2);
  const y = r.d('prepare');
  assert.equal(y.code, 0, y.out + y.err);
  assert.match(y.out, /present/); assert.doesNotMatch(y.out, /pulled/);
  assert.equal(r.pulls().length, 2, 'no pull on the second run');
  fs.rmSync(r.root, { recursive: true, force: true });
});
test('deliver prepare: a digest mismatch after the pull is exit 2', () => {
  const r = cliRepo({ cfg: config, docker: 'mismatch' });
  const x = r.d('prepare');
  assert.equal(x.code, 2, x.out + x.err);
  assert.match(x.err, /digest/);
  fs.rmSync(r.root, { recursive: true, force: true });
});
test('deliver prepare: a pull failure is exit 2', () => {
  const r = cliRepo({ cfg: config, docker: 'pullfail' });
  const x = r.d('prepare');
  assert.equal(x.code, 2, x.out + x.err);
  assert.match(x.err, /pull/);
  fs.rmSync(r.root, { recursive: true, force: true });
});

// ---- sweep and locks ----------------------------------------------------------------------------------------------------------
const lockLib = await import(path.join(SK, 'core', 'scripts', 'lib', 'lock.mjs'));
const lockHome = () => { const h = tmpDir('sweep-lock-'); fs.mkdirSync(path.join(h, 'locks'), { recursive: true, mode: 0o700 }); return h; };
test('driver sweep: a lock appearing between the ps listing and the rm stops the removal (locks are re-scanned per object)', async () => {
  const f = createFakeDocker(); const home = lockHome();
  const leftover = f.add({ labels: own('old', svc.homeTag(home)) });
  let h = null;
  // another driver locks right after the listing and records the run id (R14: before its container starts)
  const docker = async (argv, o) => { const r = await f.docker(argv, o); if (argv[0] === 'ps') { h = lockLib.acquire('p__q', { home }); h.recordRunId('old'); } return r; };
  try {
    const ctx = ctxFor(config.app.services, docker, home);
    await fac.dockerSweep(ctx);
    assert.ok(f.containers.has(leftover), 'not removed');
    assert.ok(!f.calls.some((c) => c.argv[0] === 'rm'));
    assert.ok(ctx.lines.some((l) => /^warning:.*p__q \(live\)/.test(l)), ctx.lines.join('|'));
  } finally { h?.release(); }
});
test('driver sweep: a stale lock does not block the sweep', async () => {
  const f = createFakeDocker(); const home = lockHome();
  const h = lockLib.acquire('p__q', { home });
  const leftover = f.add({ labels: own('old', svc.homeTag(home)) });
  const ctx = ctxFor(config.app.services, f.docker, home);
  ctx.deps.lockSys = { startOf: () => null }; // the recorded holder is gone
  await fac.dockerSweep(ctx);
  assert.ok(!f.containers.has(leftover));
  assert.ok(!ctx.lines.some((l) => /^warning:/.test(l)));
  h.release();
});
test('driver sweep: an unreadable lock or an odd file name blocks the sweep with one named warning', async () => {
  for (const [name, why] of [['x__y.lock', /x__y \(unreadable\)/], ['weird.lock.takeover', /weird\.lock\.takeover \(unexpected file name\)/]]) {
    const f = createFakeDocker(); const home = lockHome();
    fs.writeFileSync(path.join(home, 'locks', name), 'garbage');
    const leftover = f.add({ labels: own('old', svc.homeTag(home)) }); f.add({ labels: own('old2', svc.homeTag(home)) });
    const ctx = ctxFor(config.app.services, f.docker, home);
    await fac.dockerSweep(ctx);
    assert.ok(f.containers.has(leftover), name);
    const w = ctx.lines.filter((l) => /^warning:/.test(l));
    assert.equal(w.length, 1, ctx.lines.join('|')); assert.match(w[0], why);
  }
});
test('driver sweep: a partial removal failure is reported as such', async () => {
  const f = createFakeDocker(); const ctx = ctxFor(config.app.services, f.docker);
  const a = f.add({ labels: own('r1', svc.homeTag(ctx.fh)) }); f.cfg.rmFails.add(a);
  await fac.dockerSweep(ctx);
  assert.match(ctx.lines.join('|'), /sweep failed \(some leftovers may remain\)/);
});
test('cmdRun calls dockerSweep after the lock is acquired and before any run starts', () => {
  const src = fs.readFileSync(path.join(SK, 'core', 'scripts', 'factory.mjs'), 'utf8');
  const main = src.slice(src.indexOf('export async function main('));
  assert.ok(main.indexOf('prepare(ctx)') < main.indexOf('COMMANDS[cmd](ctx)'), 'the lock (prepare) comes before the command');
  assert.ok(src.slice(src.indexOf('export function prepare(ctx)')).indexOf('acquire(ctx.key') > 0);
  const run = src.slice(src.indexOf('export async function cmdRun('));
  const at = run.indexOf('await dockerSweep(ctx)');
  assert.ok(at > 0);
  for (const later of ["sweep(ctx);\n  let q", "deliver(ctx, 'init'", 'loop(ctx', 'checkout']) { const i = run.indexOf(later); assert.ok(i > at, `${later} must come after the docker sweep`); }
});
