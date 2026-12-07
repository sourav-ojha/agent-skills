// Phase 1c Task 10: scripts/infra-timing.mjs: the stats helpers, the arguments, the exit-2 cases and one fake-Docker run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO, tmpDir } from './helpers.mjs';

const SCRIPTS = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts');
const T = await import(path.join(SCRIPTS, 'infra-timing.mjs'));
const SVC = await import(path.join(SCRIPTS, 'lib', 'services.mjs'));
const { createFakeDocker } = await import(path.join(REPO, 'tests', 'fixtures', 'fake-docker.mjs'));

const D = (c) => `sha256:${c.repeat(64)}`;
const fixture = (t, over = {}) => {
  const dir = fs.realpathSync(tmpDir('infra-timing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.product'));
  const app = {
    services: { postgres: { image: `postgres@${D('a')}`, version: '17' }, redis: { image: `redis@${D('b')}`, version: '7' } },
    migrate: { argv: ['node', 'migrate.js'], env: { DATABASE_URL: '{postgres.owner_url}' } },
    processes: [{ name: 'api', start: ['node', 'api.js'], ready: { url: 'http://127.0.0.1:{port}/health' }, env: { PORT: '{port}', DATABASE_URL: '{postgres.app_url}' }, connects: ['postgres', 'redis'] }],
    ...over,
  };
  fs.writeFileSync(path.join(dir, '.product', 'delivery.json'), JSON.stringify({ version: 1, base: 'main', app }));
  return dir;
};

test('stats: median and nearest-rank p95', () => {
  assert.equal(T.median([]), null);
  assert.equal(T.median([5]), 5);
  assert.equal(T.median([4, 1, 3, 2]), 2.5);
  assert.equal(T.median([3, 1, 2]), 2);
  assert.equal(T.p95([]), null);
  assert.equal(T.p95(Array.from({ length: 20 }, (_, i) => i + 1)), 19);
  assert.equal(T.p95(Array.from({ length: 10 }, (_, i) => i + 1)), 10);
  assert.equal(T.p95([7]), 7);
  assert.deepEqual(T.summarize([1, 2, 3]), { n: 3, median_ms: 2, p95_ms: 3 });
});

test('arguments: defaults, --runs, --json, and refusals', () => {
  assert.deepEqual(T.parseArgs(['d']), { dir: 'd', runs: 10, json: false });
  assert.deepEqual(T.parseArgs(['d', '--runs', '3', '--json']), { dir: 'd', runs: 3, json: true });
  for (const bad of [[], ['--runs', '3'], ['d', '--runs'], ['d', '--runs', '0'], ['d', '--runs', 'x'], ['d', '--runs', '999'], ['d', '--bogus'], ['a', 'b']]) {
    assert.throws(() => T.parseArgs(bad), T.UsageError, JSON.stringify(bad));
  }
});

test('exit 2: bad arguments, a missing fixture, an invalid config, Docker unreachable (no container is ever started)', async (t) => {
  assert.equal((await T.main([])).code, 2);
  const missing = await T.main([path.join(REPO, 'no-such-fixture-dir')]);
  assert.equal(missing.code, 2); assert.match(missing.err, /fixture not usable/);
  const legacy = await T.main([fixture(t, { services: undefined, processes: undefined, start: ['node', 'a.js'], base_url: 'http://127.0.0.1:3000', migrate: undefined })]);
  assert.equal(legacy.code, 2);
  const down = createFakeDocker(); down.cfg.daemonDown = true;
  const r = await T.main([fixture(t)], { docker: down.docker });
  assert.equal(r.code, 2); assert.match(r.err, /Docker is not reachable/);
  assert.equal(down.calls.filter((c) => c.argv[0] === 'run').length, 0);
});

test('a run on the fake docker: every phase is timed per run, phases ran in order, nothing labeled is left', async (t) => {
  const dir = fixture(t);
  const fake = createFakeDocker();
  const events = [];
  let tick = 0;
  const deps = {
    docker: fake.docker,
    provision: (specs, o) => SVC.provisionServices(specs, { ...o, sleep: async () => {}, pollMs: 0 }),
    runCapture: async (argv) => { events.push(['capture', argv[1]]); return { code: 0 }; },
    allocatePort: async () => 40000 + events.length,
    startApp: (argv) => { events.push(['start', argv[1]]); return { name: argv[1] }; },
    waitReady: async () => true,
    stopApp: async (h) => { events.push(['stop', h.name]); },
    now: () => (tick += 10),
  };
  const r = await T.main([dir, '--runs', '3', '--json'], deps);
  assert.equal(r.code, 0, r.err);
  const out = JSON.parse(r.out);
  assert.equal(out.runs, 3);
  for (const p of [...T.PHASES, 'total']) assert.equal(out.phases[p].n, 3, p);
  assert.equal(out.phases.provision.median_ms, 10);
  assert.equal(out.phases.seed.median_ms, 0, 'no seed configured: zero, not missing');
  assert.deepEqual(events.slice(0, 3), [['capture', 'migrate.js'], ['start', 'api.js'], ['stop', 'api.js']]);
  assert.equal(events.filter((e) => e[0] === 'capture').length, 3, 'migrate once per run');
  assert.equal([...fake.containers.values()].filter((c) => c.labels['factory.run']).length, 0);
  assert.equal(fake.calls.filter((c) => c.argv[0] === 'restart').length, 3);
  // the table form
  const tbl = await T.main([dir, '--runs', '1'], deps);
  assert.equal(tbl.code, 0); assert.match(tbl.out, /^phase\s+median ms\s+p95 ms/); assert.match(tbl.out, /\ntotal\s/);
});

test('a failing phase exits 1 and still removes every container it labeled', async (t) => {
  const dir = fixture(t);
  const fake = createFakeDocker();
  const r = await T.main([dir, '--runs', '2'], {
    docker: fake.docker,
    provision: (specs, o) => SVC.provisionServices(specs, { ...o, sleep: async () => {}, pollMs: 0 }),
    runCapture: async () => ({ code: 1 }),
  });
  assert.equal(r.code, 1); assert.match(r.err, /migrate failed/);
  assert.equal([...fake.containers.values()].filter((c) => c.labels['factory.run']).length, 0);
});

const fakeDeps = (fake, over = {}) => ({
  docker: fake.docker,
  provision: (specs, o) => SVC.provisionServices(specs, { ...o, sleep: async () => {}, pollMs: 0 }),
  runCapture: async () => ({ code: 0 }),
  allocatePort: async () => 40001,
  startApp: (argv) => ({ name: argv[1] }),
  waitReady: async () => true,
  stopApp: async () => {},
  log: () => {},
  ...over,
});
const left = (fake) => [...fake.containers.values()].filter((c) => c.labels['factory.run']).length;

test('I1: the run id is printed first; SIGINT/SIGTERM/SIGHUP sweep that run id, then exit 128+n; handlers are removed afterwards', async (t) => {
  for (const [sig, n] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]]) {
    const dir = fixture(t);
    const fake = createFakeDocker();
    const { EventEmitter } = await import('node:events');
    const em = new EventEmitter();
    const logs = []; const exits = [];
    let sweeps = 0;
    const exited = new Promise((res) => { em.once('exited', res); });
    const deps = fakeDeps(fake, {
      signals: em, log: (m) => logs.push(m), exit: (c) => { exits.push(c); em.emit('exited'); },
      // the signal arrives while migrate runs, with both containers up
      runCapture: async () => { em.emit(sig); await exited; sweeps = left(fake); return { code: 1 }; },
    });
    const before = fake.calls.length;
    const r = await T.main([dir, '--runs', '1'], deps);
    assert.match(logs[0], /^infra-timing: run id t-[0-9a-f]+ /, 'the run id is printed before provisioning');
    assert.deepEqual(exits, [128 + n], sig);
    assert.equal(sweeps, 0, 'the containers were already removed when exit was called');
    assert.ok(fake.calls.slice(before).some((c) => c.argv[0] === 'rm'), 'a docker rm happened for the sweep');
    assert.equal(left(fake), 0);
    assert.equal(r.code, 1);
    assert.equal(em.listenerCount(sig), 0, 'handlers removed in the finally');
  }
});

test('M3/M4/M6: a failed wait still stops the processes and removes the containers; a stop failure is reported with the run failure', async (t) => {
  const dir = fixture(t);
  const fake = createFakeDocker();
  const stopped = [];
  const r = await T.main([dir, '--runs', '1'], fakeDeps(fake, {
    waitReady: async () => false,
    stopApp: async (h) => { stopped.push(h.name); throw new Error('group would not die'); },
  }));
  assert.equal(r.code, 1);
  assert.match(r.err, /process api was not ready/);
  assert.match(r.err, /cleanup failed: stop process: group would not die/, 'both errors are reported');
  assert.deepEqual(stopped, ['api.js']);
  assert.equal(left(fake), 0);
});

test('M3: a container that cannot be removed is reported together with the run failure', async (t) => {
  const dir = fixture(t);
  const fake = createFakeDocker();
  const r = await T.main([dir, '--runs', '1'], fakeDeps(fake, {
    runCapture: async () => { for (const c of fake.containers.values()) fake.cfg.rmFails.add(c.id); return { code: 1 }; },
  }));
  assert.equal(r.code, 1);
  assert.match(r.err, /migrate failed/);
  assert.match(r.err, /cleanup failed: .*remove services/);
});

test('M5: neither the output nor an error carries an admin or owner password or URL', async (t) => {
  const dir = fixture(t);
  for (const args of [['--json'], [], ['--json', '--fail']]) {
    const fake = createFakeDocker();
    const secrets = []; let H = null;
    const failing = args.includes('--fail');
    const r = await T.main([dir, '--runs', '1', ...args.filter((a) => a !== '--fail')], fakeDeps(fake, {
      provision: async (specs, o) => { H = await SVC.provisionServices(specs, { ...o, sleep: async () => {}, pollMs: 0 }); return H; },
      runCapture: async () => ({ code: failing ? 1 : 0 }),
    }));
    secrets.push(H.postgres.adminPassword, H.redis.adminPassword, H.postgres.ownerUrl, H.postgres.appUrl, H.postgres.ownerUrl.match(/:\/\/[^:]+:([^@]+)@/)[1]);
    const text = r.out + r.err;
    assert.ok(secrets.length >= 4);
    for (const sct of secrets) assert.ok(!text.includes(sct), 'a secret reached the output');
    assert.ok(!/postgres:\/\/|redis:\/\//.test(text));
  }
});
