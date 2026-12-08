// Phase 1c Task 1: config schema for services, migrate and processes, and the placeholder resolver.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { REPO } from './helpers.mjs';

const LIB = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib');
const { parseConfig } = await import(path.join(LIB, 'config.mjs'));
const { resolvePlaceholders, placeholderRefs } = await import(path.join(LIB, 'placeholders.mjs'));

const DIGEST = `sha256:${'a'.repeat(64)}`;
const PG = `postgres@${DIGEST}`;
const RD = `redis@${DIGEST}`;
const proc = (name, extra = {}) => ({ name, start: ['node', `${name}.js`], ready: { url: 'http://127.0.0.1:{port}/health' }, ...extra });
const errs = (app) => parseConfig({ app }).errors;
const has = (list, re) => list.some((m) => re.test(m));

test('a digest-pinned image is accepted, with extensions', () => {
  const { config, errors } = parseConfig({ app: { services: { postgres: { image: PG, version: '17', extensions: ['pgcrypto'] }, redis: { image: RD, version: '7' } } } });
  assert.deepEqual(errors, []);
  assert.deepEqual(config.app.services, { postgres: { image: PG, version: '17', extensions: ['pgcrypto'] }, redis: { image: RD, version: '7' } });
});

test('(a) a tag-only image is rejected and the message names the digest rule', () => {
  const e = errs({ services: { postgres: { image: 'postgres:17', version: '17' } } });
  assert.ok(has(e, /app\.services\.postgres\.image.*sha256/), e.join('\n'));
  assert.ok(has(errs({ services: { postgres: { image: 'postgres@sha256:abc', version: '17' } } }), /app\.services\.postgres\.image/));
});

test('services reject unknown services and keys, and a missing version', () => {
  assert.ok(has(errs({ services: { mysql: { image: PG, version: '8' } } }), /unknown key "mysql"/));
  assert.ok(has(errs({ services: { postgres: { image: PG, version: '17', x: 1 } } }), /unknown key "x"/));
  assert.ok(has(errs({ services: { postgres: { image: PG } } }), /app\.services\.postgres\.version/));
});

test('(b) app.start together with app.processes is rejected', () => {
  assert.ok(has(errs({ start: ['node', 'a.js'], processes: [proc('api')] }), /app\.start.*app\.processes|app\.processes.*app\.start/));
});

test('(c) depends_on naming an unknown process, or forming a cycle, is rejected', () => {
  assert.ok(has(errs({ processes: [proc('a', { entry: true, depends_on: ['ghost'] })] }), /depends_on.*"ghost"/));
  const cyc = errs({ processes: [proc('a', { entry: true, depends_on: ['b'] }), proc('b', { depends_on: ['a'] })] });
  assert.ok(has(cyc, /cycle/), cyc.join('\n'));
  assert.ok(has(errs({ processes: [proc('a', { entry: true, depends_on: ['a'] })] }), /cycle|itself/));
});

test('(d, R1) several processes need exactly one entry; a single process is implicitly the entry', () => {
  assert.deepEqual(errs({ processes: [proc('api')] }), []);
  assert.deepEqual(errs({ processes: [proc('api'), proc('web', { entry: true })] }), []);
  assert.ok(has(errs({ processes: [proc('api'), proc('web')] }), /exactly one.*entry/));
  assert.ok(has(errs({ processes: [proc('api', { entry: true }), proc('web', { entry: true })] }), /exactly one.*entry/));
});

test('processes validate names, start, ready, env, connects', () => {
  assert.ok(has(errs({ processes: [proc('A b')] }), /name/));
  assert.ok(has(errs({ processes: [proc('a'), proc('a', { entry: true })] }), /duplicate/));
  assert.ok(has(errs({ processes: [{ name: 'a', ready: { url: 'http://127.0.0.1:{port}/' } }] }), /start/));
  assert.ok(has(errs({ processes: [{ name: 'a', start: ['x'] }] }), /ready/));
  assert.ok(has(errs({ processes: [proc('a', { ready: { url: 'http://127.0.0.1:{port}/', log_pattern: 'x' } })] }), /exactly one/));
  assert.ok(has(errs({ processes: [proc('a', { ready: { url: 'https://example.com/' } })] }), /ready\.url/));
  assert.ok(has(errs({ processes: [proc('a', { env: { X: 5 } })] }), /env/));
  assert.ok(has(errs({ processes: [proc('a', { connects: ['nope'] })] }), /connects.*"nope"/));
  assert.deepEqual(errs({ services: { postgres: { image: PG, version: '17' } }, processes: [proc('a', { connects: ['postgres'], env: { D: '{postgres.app_url}', P: '{port}' } })] }), []);
  assert.ok(has(errs({ processes: [proc('a', { unknown: 1 })] }), /unknown key "unknown"/));
});

test('log_pattern readiness is accepted', () => {
  const { config, errors } = parseConfig({ app: { processes: [proc('a', { ready: { log_pattern: 'listening on', timeout_s: 30 } })] } });
  assert.deepEqual(errors, []);
  assert.deepEqual(config.app.processes[0].ready, { log_pattern: 'listening on', timeout_s: 30 });
  assert.equal(config.app.processes[0].entry, true);
});

test('migrate and seed accept {argv, env}; seed also keeps the plain argv array', () => {
  const { config, errors } = parseConfig({ app: { services: { postgres: { image: PG, version: '17' } }, migrate: { argv: ['pnpm', 'migrate'], env: { DATABASE_URL: '{postgres.owner_url}' } }, seed: { argv: ['pnpm', 'seed'] } } });
  assert.deepEqual(errors, []);
  assert.deepEqual(config.app.migrate, { argv: ['pnpm', 'migrate'], env: { DATABASE_URL: '{postgres.owner_url}' } });
  assert.deepEqual(config.app.seed, { argv: ['pnpm', 'seed'] });
  assert.deepEqual(parseConfig({ app: { seed: ['npm', 'run', 'seed'] } }).config.app.seed, ['npm', 'run', 'seed']);
  assert.ok(has(errs({ migrate: ['pnpm', 'migrate'] }), /app\.migrate/));
  assert.ok(has(errs({ migrate: { argv: [] } }), /app\.migrate\.argv/));
  assert.ok(has(errs({ migrate: { argv: ['x'], env: { A: 1 } } }), /app\.migrate\.env/));
  assert.ok(has(errs({ seed: { argv: ['x'], bogus: 1 } }), /unknown key "bogus"/));
});

test('(g) unknown placeholders are rejected at parse time; {port} outside a process is too', () => {
  assert.ok(has(errs({ migrate: { argv: ['x'], env: { A: '{foo.bar}' } } }), /\{foo\.bar\}/));
  assert.ok(has(errs({ seed: { argv: ['x'], env: { A: '{port}' } } }), /\{port\}/));
  assert.ok(has(errs({ processes: [proc('a', { env: { A: '{process.ghost.url}' } })] }), /ghost/));
  assert.ok(has(errs({ processes: [proc('a', { env: { A: '{redis.url}' } })] }), /redis/));
  assert.deepEqual(errs({ migrate: { argv: ['x'], env: { A: '{{literal}}' } } }), []);
  assert.deepEqual(errs({ processes: [proc('a', { entry: true }), proc('b', { env: { A: '{process.a.url}' } })] }), []);
});

test('(e) {port} without a process context throws', () => {
  assert.throws(() => resolvePlaceholders('{port}', {}), /port/);
});

test('(f) {{port}} resolves to the literal {port}; }} too', () => {
  assert.equal(resolvePlaceholders('{{port}}', {}), '{port}');
  assert.equal(resolvePlaceholders('a{{b}}c', {}), 'a{b}c');
});

test('resolvePlaceholders substitutes known forms', () => {
  const ctx = { port: 4010, process: { api: { url: 'http://127.0.0.1:4001' } }, postgres: { owner_url: 'postgres://o', app_url: 'postgres://a' }, redis: { url: 'redis://r' } };
  assert.equal(resolvePlaceholders('http://127.0.0.1:{port}/x {process.api.url} {postgres.owner_url} {postgres.app_url} {redis.url}', ctx), 'http://127.0.0.1:4010/x http://127.0.0.1:4001 postgres://o postgres://a redis://r');
  assert.throws(() => resolvePlaceholders('{foo.bar}', ctx), /foo\.bar/);
  assert.throws(() => resolvePlaceholders('{postgres.owner_url}', {}), /postgres/);
  assert.throws(() => resolvePlaceholders('{process.web.url}', ctx), /web/);
  assert.throws(() => resolvePlaceholders('{redis.url}', {}), /redis/);
});

test('placeholderRefs lists references, ignoring escapes, and flags unknown ones', () => {
  assert.deepEqual(placeholderRefs('{port} {{port}} {process.api.url} {redis.url}'), ['port', 'process.api.url', 'redis.url']);
  assert.deepEqual(placeholderRefs('plain'), []);
  assert.deepEqual(placeholderRefs('{foo.bar}'), ['foo.bar']);
  assert.deepEqual(placeholderRefs('x {'), ['{']);
});

test('(h) a legacy config parses as before, with the new keys null', () => {
  const { config, errors } = parseConfig({ app: { start: ['npm', 'run', 'dev'], base_url: 'http://127.0.0.1:3000' } });
  assert.deepEqual(errors, []);
  assert.deepEqual(config.app, { setup: null, start: ['npm', 'run', 'dev'], stop: null, base_url: 'http://127.0.0.1:3000', ready: null, logs_dir: null, seed: null, env_example: null, cli: null, ui: null, services: null, migrate: null, processes: null });
});

test('runtime process env rejects {postgres.owner_url}; migrate and seed accept it', () => {
  const svc = { postgres: { image: PG, version: '17' } };
  const e = errs({ services: svc, processes: [proc('a', { env: { D: '{postgres.owner_url}' } })] });
  assert.ok(has(e, /app\.processes\[0\]\.env\.D.*owner_url.*app\.migrate and app\.seed/), e.join('\n'));
  assert.ok(has(errs({ services: svc, processes: [proc('a', { start: ['x', '{postgres.owner_url}'] })] }), /owner_url/));
  const own = { DATABASE_URL: '{postgres.owner_url}' };
  assert.deepEqual(errs({ services: svc, migrate: { argv: ['m'], env: own }, seed: { argv: ['s'], env: own } }), []);
  assert.deepEqual(errs({ services: svc, processes: [proc('a', { env: { D: '{postgres.app_url}' } })] }), []);
});

test('the spec example config parses with no errors', async () => {
  const fs = await import('node:fs');
  const spec = fs.readFileSync(path.join(REPO, 'docs', 'factory', 'specs', 'phase-1c-infra-sandbox.md'), 'utf8');
  const m = /### Config[\s\S]*?```json\n([\s\S]*?)\n```/.exec(spec);
  assert.ok(m, 'example block not found in the spec');
  const { config, errors } = parseConfig(JSON.parse(`{${m[1]}}`));
  assert.deepEqual(errors, []);
  assert.equal(config.app.processes.find((p) => p.entry).name, 'web');
});

// Final review m-6: services or migrate with the legacy app.start is a parse error (not a plan-time throw per verification).
test('config: app.start combined with app.services or app.migrate is a config error', () => {
  const PGX = `postgres@sha256:${'a'.repeat(64)}`;
  const parse = (app) => parseConfig({ app }).errors;
  const start = ['node', 'api.js'];
  assert.ok(parse({ start, base_url: 'http://127.0.0.1:3000', services: { postgres: { image: PGX, version: '17' } } }).some((e) => /app\.start and app\.services cannot both be set/.test(e)));
  assert.ok(parse({ start, base_url: 'http://127.0.0.1:3000', migrate: { argv: ['node', 'm.js'] } }).some((e) => /app\.start and app\.migrate cannot both be set/.test(e)));
  assert.deepEqual(parse({ start, base_url: 'http://127.0.0.1:3000' }).filter((e) => /cannot both be set/.test(e)), [], 'legacy start alone is fine');
});

// Final re-review N-2: the parser accepts exactly the versions the runtime check can match (one shared pattern), so a version such
// as "16-bookworm" is a config error, not an InfraFault on every verification.
test('config: app.services.*.version uses the runtime check\'s pattern (digits and dots only)', async () => {
  const SV = await import(path.join(LIB, 'services.mjs'));
  const CF = await import(path.join(LIB, 'config.mjs'));
  const verErr = (name, image, version) => parseConfig({ app: { processes: [{ name: 'api', start: ['node', 'a.js', '{port}'], ready: { url: '/health' }, entry: true }], migrate: { argv: ['node', 'm.js'] }, services: { [name]: { image, version } } } }).errors.filter((e) => /\.version/.test(e));
  for (const bad of ['16-bookworm', '18beta1', '7.2-rc', '17.', '.17', 'v17', '1'.repeat(21)]) {
    const errs = verErr('postgres', PG, bad);
    assert.equal(errs.length, 1, `${bad} must be rejected at parse`);
    assert.match(errs[0], /digits and dots/, 'the message names the allowed pattern');
    assert.equal(SV.versionMatches(bad, '17.2'), false);
  }
  for (const [name, image, good, server] of [['postgres', PG, '17', '17.2 (Debian 17.2-1.pgdg120+1)'], ['redis', RD, '7.2', '7.2.5'], ['postgres', PG, '17.2', '17.2']]) {
    assert.deepEqual(verErr(name, image, good), [], `${good} parses`);
    assert.equal(SV.versionMatches(good, server), true, `${good} matches ${server} at runtime`);
  }
  assert.equal(CF.SERVICE_VERSION, SV.SERVICE_VERSION, 'one shared pattern');
});
