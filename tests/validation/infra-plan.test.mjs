// Phase 1c Task 7: the normalised multi-process plan.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO } from './helpers.mjs';

const LIB = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib');
const { parseConfig } = await import(path.join(LIB, 'config.mjs'));
const P = await import(path.join(LIB, 'infraplan.mjs'));
const { infraPlan, startOrder, connectPortsFor, originOf, resolveProcessEnv, resolvePhase, UiConfigError } = P;
const FIX = JSON.parse(fs.readFileSync(path.join(REPO, 'tests', 'validation', 'infra-plan.legacy-fixtures.json'), 'utf8'));

const D = `sha256:${'a'.repeat(64)}`;
const SVC = { postgres: { image: `postgres@${D}`, version: '17' }, redis: { image: `redis@${D}`, version: '7' } };
const proc = (name, extra = {}) => ({ name, start: ['node', `${name}.js`], ready: { url: 'http://127.0.0.1:{port}/health' }, ...extra });
const cfg = (app) => { const r = parseConfig({ app }); assert.deepEqual(r.errors, []); return r.config; };
const handles = { postgres: { owner_url: 'postgres://owner:secret@127.0.0.1:5432/db', app_url: 'postgres://app:pw@127.0.0.1:5432/db' }, redis: { url: 'redis://127.0.0.1:6379' } };

test('legacy configs yield exactly what the old appPlan yielded (frozen fixtures), plus the normalised fields', () => {
  for (const [k, c] of Object.entries(FIX.cfgs)) for (const ui of [false, true]) {
    const old = FIX.out[`${k}|${ui}`];
    if (old.throws) { assert.throws(() => infraPlan(c, { ui }), (e) => e instanceof UiConfigError && e.message === old.throws); continue; }
    const plan = infraPlan(c, { ui });
    const { processes, services, migrate, entry, ...legacy } = plan;
    assert.deepEqual(legacy, old, k);
    assert.equal(services, null); assert.equal(migrate, null); assert.equal(entry, 'app');
    assert.deepEqual(processes, [{ name: 'app', start: old.start, ready: old.ready, env: {}, dependsOn: [], connects: [], entry: true, port: old.port }]);
    assert.equal(originOf(plan, null), old.ui ? old.ui.origin : `http://127.0.0.1:${old.port}`);
  }
});

test('legacy validation errors are unchanged', () => {
  assert.throws(() => infraPlan({}, {}), /config\.app is required/);
  assert.throws(() => infraPlan({ app: { base_url: 'http://localhost:1', ready: { log_pattern: 'x' } } }), /app\.start is required/);
  assert.throws(() => infraPlan({ app: { start: ['a'], base_url: 'http://evil.com:1', ready: { log_pattern: 'x' } } }), /app\.base_url must be/);
  assert.throws(() => infraPlan({ app: { start: ['a'], base_url: 'http://localhost:1', ready: { url: 'http://localhost:2/' } } }), /same port/);
});

const web3 = () => cfg({
  services: SVC,
  migrate: { argv: ['npm', 'run', 'migrate'], env: { DATABASE_URL: '{postgres.owner_url}' } },
  seed: { argv: ['npm', 'run', 'seed'], env: { DATABASE_URL: '{postgres.owner_url}' } },
  ui: { entry: '/' },
  processes: [
    proc('web', { entry: true, depends_on: ['api'], env: { API: '{process.api.url}', SELF: 'http://127.0.0.1:{port}' } }),
    proc('api', { depends_on: ['worker'], env: { PORT: '{port}', DATABASE_URL: '{postgres.app_url}', REDIS_URL: '{redis.url}' }, connects: ['postgres', 'redis'] }),
    proc('worker'),
  ],
});

test('multi-process plan: shape, entry, ports unknown at plan time', () => {
  const plan = infraPlan(web3(), { ui: true });
  assert.equal(plan.kind, 'api');
  assert.equal(plan.entry, 'web');
  assert.deepEqual(plan.processes.map((p) => [p.name, p.entry, p.port]), [['web', true, null], ['api', false, null], ['worker', false, null]]);
  assert.deepEqual(plan.processes[0].dependsOn, ['api']);
  assert.equal(plan.processes[0].connects, null);
  assert.deepEqual(plan.seed, { argv: ['npm', 'run', 'seed'], env: { DATABASE_URL: '{postgres.owner_url}' } });
  assert.ok(plan.services.postgres && plan.migrate);
  assert.equal(plan.ui.origin, null);
  assert.equal(originOf(plan, { processes: { web: 41234, api: 1, worker: 2 } }), 'http://127.0.0.1:41234');
  assert.throws(() => originOf(plan, { processes: {} }), /entry process "web"/);
});

test('an array seed is normalised to { argv, env }; ui plan needs app.ui', () => {
  const c = cfg({ seed: ['npm', 'run', 'seed'], processes: [proc('only')] });
  assert.deepEqual(infraPlan(c).seed, { argv: ['npm', 'run', 'seed'], env: {} });
  assert.equal(infraPlan(c).entry, 'only');
  assert.throws(() => infraPlan(c, { ui: true }), (e) => e instanceof UiConfigError);
});

test('startOrder: topological, stable, diamond', () => {
  const mk = (n, d = []) => ({ name: n, dependsOn: d });
  assert.deepEqual(startOrder(web3().app.processes.map((p) => mk(p.name, p.depends_on))), ['worker', 'api', 'web']);
  const diamond = [mk('top', ['left', 'right']), mk('left', ['base']), mk('right', ['base']), mk('base'), mk('free')];
  assert.deepEqual(startOrder(diamond), ['base', 'left', 'right', 'top', 'free']);
  assert.deepEqual(startOrder([mk('a'), mk('b'), mk('c')]), ['a', 'b', 'c']);
  assert.throws(() => startOrder([mk('a', ['b']), mk('b', ['a'])]), /cycle/);
  assert.throws(() => startOrder([mk('a', ['zz'])]), /unknown process "zz"/);
});

const planOf = (...names) => ({ processes: names.map((name) => ({ name })) });

test('connectPortsFor: default is all other plan processes and no services; explicit service connect; own bind', () => {
  const ports = { processes: { web: 3001, api: 3002, worker: 3003 }, services: { postgres: 5432, redis: 6379 } };
  const plan = planOf('web', 'api', 'worker');
  assert.deepEqual(connectPortsFor({ name: 'web', connects: null }, { ports, plan }), { bind: [3001], connect: [3002, 3003] });
  assert.deepEqual(connectPortsFor({ name: 'api', connects: ['postgres', 'redis'] }, { ports, plan }), { bind: [3002], connect: [5432, 6379] });
  assert.deepEqual(connectPortsFor({ name: 'api', connects: ['worker', 'postgres', 'worker'] }, { ports, plan }), { bind: [3002], connect: [3003, 5432] });
  assert.deepEqual(connectPortsFor({ name: 'worker', connects: [] }, { ports, plan }), { bind: [3003], connect: [] });
});

test('connectPortsFor: unknown names, unconfigured services and Docker daemon ports are errors', () => {
  const ports = { processes: { a: 3001, b: 3002 }, services: { postgres: 5432 } };
  const plan = planOf('a', 'b');
  assert.throws(() => connectPortsFor({ name: 'a', connects: ['redis'] }, { ports, plan }), /service "redis".*not configured/);
  assert.throws(() => connectPortsFor({ name: 'a', connects: ['nope'] }, { ports, plan }), /unknown process "nope"/);
  assert.throws(() => connectPortsFor({ name: 'c', connects: null }, { ports, plan }), /not an integer/);
  for (const bad of [2375, 2376]) {
    assert.throws(() => connectPortsFor({ name: 'a', connects: null }, { ports: { processes: { a: bad, b: 3002 } }, plan }), /Docker daemon port/);
    assert.throws(() => connectPortsFor({ name: 'a', connects: null }, { ports: { processes: { a: 3001, b: bad } }, plan }), /Docker daemon port/);
    assert.throws(() => connectPortsFor({ name: 'a', connects: ['postgres'] }, { ports: { processes: { a: 3001 }, services: { postgres: bad } }, plan }), /Docker daemon port/);
  }
});

test('I2: connectPortsFor fails closed on invalid ports, ignores ports.processes keys outside the plan, never lists the own port', () => {
  const plan = planOf('a', 'b');
  for (const bad of [0, 65536, -1, 1.5, '3002', NaN, null, undefined]) {
    assert.throws(() => connectPortsFor({ name: 'a', connects: null }, { ports: { processes: { a: 3001, b: bad } }, plan }), /not an integer 1-65535/, String(bad));
    assert.throws(() => connectPortsFor({ name: 'a', connects: ['b'] }, { ports: { processes: { a: 3001, b: bad } }, plan }), /not an integer 1-65535/, String(bad));
    assert.throws(() => connectPortsFor({ name: 'a', connects: null }, { ports: { processes: { a: bad, b: 3002 } }, plan }), /not an integer 1-65535/, String(bad));
    assert.throws(() => connectPortsFor({ name: 'a', connects: ['postgres'] }, { ports: { processes: { a: 3001 }, services: { postgres: bad } }, plan }), /not an integer 1-65535|not configured/, String(bad));
  }
  // a stray key in ports.processes is not granted by default
  assert.deepEqual(connectPortsFor({ name: 'a', connects: null }, { ports: { processes: { a: 3001, b: 3002, stray: 9999 } }, plan }), { bind: [3001], connect: [3002] });
  // a peer or service sharing the own port is refused rather than listed
  assert.throws(() => connectPortsFor({ name: 'a', connects: null }, { ports: { processes: { a: 3001, b: 3001 } }, plan }), /shares its own port/);
  assert.throws(() => connectPortsFor({ name: 'a', connects: ['postgres'] }, { ports: { processes: { a: 3001 }, services: { postgres: 3001 } }, plan }), /shares its own port/);
  // no plan, no default
  assert.throws(() => connectPortsFor({ name: 'a', connects: null }, { ports: { processes: { a: 3001 } } }), /needs the plan/);
});

test('I1: ready.url must carry {port} as the URL port, exactly once; localhost is pinned case-insensitively', () => {
  const one = (url) => infraPlan({ app: { processes: [{ name: 'a', entry: true, start: ['x'], ready: { url } }] } });
  for (const bad of ['http://127.0.0.1:5432/h?p={port}', 'http://127.0.0.1:{port}{port}/', 'http://127.0.0.1:{port}{port}', 'http://127.0.0.1:5432/{port}', 'http://127.0.0.1/{port}', 'http://127.0.0.1:{port}x/h', 'http://user@evil.com:{port}/']) {
    assert.throws(() => one(bad), /ready\.url/, bad);
  }
  assert.equal(one('http://LOCALHOST:{port}/h').processes[0].ready.url, 'http://127.0.0.1:{port}/h');
  assert.equal(one('HTTP://LocalHost:{port}/').processes[0].ready.url, 'http://127.0.0.1:{port}/');
  assert.equal(one('http://127.0.0.1:{port}/h?x={port}').processes[0].ready.url.startsWith('http://127.0.0.1:{port}/'), true);
});

test('I3: a process named postgres or redis is refused (plan time and config)', () => {
  for (const n of ['postgres', 'redis']) {
    assert.throws(() => infraPlan({ app: { processes: [{ name: n, entry: true, start: ['x'], ready: { log_pattern: 'up' } }] } }), new RegExp(`"${n}" clashes with the ${n} service`));
    assert.ok(parseConfig({ app: { processes: [proc(n)] } }).errors.some((m) => new RegExp(`"${n}" clashes`).test(m)));
  }
});

test('M3: app.services or app.migrate with legacy app.start is refused', () => {
  const legacy = { start: ['x'], base_url: 'http://127.0.0.1:3000', ready: { log_pattern: 'up' } };
  assert.throws(() => infraPlan({ app: { ...legacy, services: SVC } }), /need app\.processes/);
  assert.throws(() => infraPlan({ app: { ...legacy, migrate: { argv: ['m'] } } }), /need app\.processes/);
});

test('per-process env resolves with that process context only; the owner URL never reaches a runtime process', () => {
  const plan = infraPlan(web3(), { ui: true });
  const ports = { processes: { web: 3001, api: 3002, worker: 3003 } };
  const [web, api] = plan.processes;
  assert.deepEqual(resolveProcessEnv(web, { ports, handles }), { API: 'http://127.0.0.1:3002', SELF: 'http://127.0.0.1:3001' });
  assert.deepEqual(resolveProcessEnv(api, { ports, handles }), { PORT: '3002', DATABASE_URL: handles.postgres.app_url, REDIS_URL: handles.redis.url });
  for (const p of plan.processes) assert.ok(!JSON.stringify(resolveProcessEnv(p, { ports, handles })).includes('owner'), p.name);
  // even a hand-built process asking for the owner URL cannot get it
  assert.throws(() => resolveProcessEnv({ name: 'x', env: { U: '{postgres.owner_url}' } }, { ports: { processes: { x: 1 } }, handles }), /owner_url/);
  // the process's own {port} is not available to a process with no allocated port
  assert.throws(() => resolveProcessEnv(api, { ports: { processes: {} }, handles }), /\{port\}/);
});

test('migrate and seed env get the owner URL and no {port}', () => {
  const plan = infraPlan(web3());
  assert.deepEqual(resolvePhase(plan.migrate, { handles }).env, { DATABASE_URL: handles.postgres.owner_url });
  assert.deepEqual(resolvePhase(plan.seed, { handles }).env, { DATABASE_URL: handles.postgres.owner_url });
  assert.equal(resolvePhase(null, { handles }), null);
  assert.throws(() => resolvePhase({ argv: ['x', '{port}'] }, { handles }), /\{port\}/);
});

test('plan-time errors on hand-built processes', () => {
  const base = (processes, extra = {}) => ({ app: { processes, ...extra } });
  const mk = (n, extra = {}) => ({ name: n, start: ['x'], ready: { url: 'http://127.0.0.1:{port}/' }, ...extra });
  assert.throws(() => infraPlan(base([mk('a', { entry: true }), mk('b', { entry: true })])), /more than one entry/);
  assert.throws(() => infraPlan(base([mk('a'), mk('b')])), /no entry process/);
  assert.throws(() => infraPlan(base([mk('a', { entry: true, connects: ['ghost'] })])), /unknown process or unconfigured service "ghost"/);
  assert.throws(() => infraPlan(base([mk('a', { entry: true, connects: ['redis'] })])), /unconfigured service "redis"/);
  assert.throws(() => infraPlan(base([mk('a', { entry: true, ready: { url: 'http://127.0.0.1:3000/' } })])), /must use \{port\}/);
  assert.throws(() => infraPlan(base([mk('a', { entry: true, ready: { url: 'http://example.com:{port}/' } })])), /host must be 127\.0\.0\.1/);
  assert.throws(() => infraPlan(base([mk('a', { entry: true, depends_on: ['a'] })])), /cycle/);
  assert.throws(() => infraPlan(base([mk('a', { entry: true, depends_on: ['q'] })])), /unknown process "q"/);
  assert.throws(() => infraPlan(base([mk('a', { entry: true }), mk('a')])), /duplicate process name/);
});

test('ready.url with localhost is pinned to 127.0.0.1; log_pattern readiness is kept', () => {
  const plan = infraPlan({ app: { processes: [
    { name: 'a', entry: true, start: ['x'], ready: { url: 'http://localhost:{port}/h', timeout_s: 5 } },
    { name: 'b', start: ['x'], ready: { log_pattern: 'up' } },
  ] } });
  assert.deepEqual(plan.processes[0].ready, { url: 'http://127.0.0.1:{port}/h', timeout_s: 5 });
  assert.deepEqual(plan.processes[1].ready, { log_pattern: 'up' });
});
