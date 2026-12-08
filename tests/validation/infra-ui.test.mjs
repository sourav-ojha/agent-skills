// Phase 1c Task 9: ui scenarios with app.processes. The browser profile reaches the entry port plus the process ports the entry
// process connects to (never a service port, never a Docker port); --allowed-origins is the entry origin plus those api origins;
// the multi-process refusal is lifted; the literal-port lint applies only under app.processes (legacy sets lint as before).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, tmpDir } from './helpers.mjs';
import { createFakeDocker } from '../fixtures/fake-docker.mjs';

const lib = (f) => import(path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib', f));
const VF = await lib('verify.mjs');
const GS = await lib('gitsafe.mjs');
const CFG = await lib('config.mjs');
const SVC = await lib('services.mjs');
const BR = await lib('browser.mjs');
const SC = await lib('scenarios.mjs');

const VCH = `sha256:${'4'.repeat(64)}`;
const D = `sha256:${'a'.repeat(64)}`;
const CANARY = 'fx-c1c1c1';
const rawGit = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8', env: GS.gitEnv() });
const uiSc = (n = 1) => ({ id: `S-${n}`, covers: [`AC-${n}`], kind: 'ui', steps: ['Open the list page'], expect: [`The list shows ${CANARY}`] });
const docs = (list = [uiSc()]) => ({ feature: 'FEATURE-001', criteria_hash: VCH, canary: CANARY, scenarios: list });

const procs3 = (webConnects) => [
  { name: 'api', start: ['node', 'api.js'], ready: { url: 'http://127.0.0.1:{port}/health' }, env: { DATABASE_URL: '{postgres.app_url}', REDIS_URL: '{redis.url}', PORT: '{port}' }, connects: ['postgres', 'redis'] },
  { name: 'worker', start: ['node', 'worker.js'], ready: { url: 'http://127.0.0.1:{port}/health' }, env: { PORT: '{port}' } },
  { name: 'web', start: ['node', 'web.js'], depends_on: ['api'], entry: true, ready: { url: 'http://127.0.0.1:{port}/' }, env: { API_URL: '{process.api.url}', PORT: '{port}' }, ...(webConnects ? { connects: webConnects } : {}) },
];
const multiApp = (webConnects) => ({
  setup: ['npm', 'ci'],
  services: { postgres: { image: `postgres@${D}`, version: '17' }, redis: { image: `redis@${D}`, version: '7' } },
  migrate: { argv: ['node', 'migrate.js'], env: { DATABASE_URL: '{postgres.owner_url}' } },
  processes: procs3(webConnects),
  ui: { entry: '/' },
  env_example: '.env.example',
});

function world(t, { app = multiApp(), scenarios = docs() } = {}) {
  const root = fs.realpathSync(tmpDir('infra-ui-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fh = path.join(root, 'fh'); fs.mkdirSync(fh);
  const prev = process.env.FACTORY_HOME; process.env.FACTORY_HOME = fh;
  t.after(() => { if (prev === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = prev; });
  const clone = path.join(root, 'clone'); fs.mkdirSync(clone);
  const g = (...a) => { const r = rawGit(clone, ...a); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@x'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(clone, '.env.example'), 'FOO=base\n');
  g('add', '-A'); g('commit', '-q', '-m', 'base'); g('update-ref', 'refs/remotes/origin/main', 'HEAD');
  fs.writeFileSync(path.join(clone, 'api.js'), '// feature\n');
  g('add', '-A'); g('commit', '-q', '-m', 'feature'); const sha = g('rev-parse', 'HEAD');
  const { config, errors } = CFG.parseConfig({ base: 'main', app });
  assert.deepEqual(errors, []);
  const git = (...a) => GS.gitSafeOpts(clone, a);
  const args = (over = {}) => ({ repoKey: 'o__r', id: 'FEATURE-001', sha, baseRef: 'refs/remotes/origin/main', config, scenarios, criteriaHash: VCH, git, ...over });
  return { root, fh, fhReal: fs.realpathSync(fh), args };
}

function seams(w, { docker = createFakeDocker(), log = [], over = {} } = {}) {
  let nextPort = 41000;
  const s = {
    docker: (argv, o) => docker.docker(argv, o),
    provision: (specs, o) => SVC.provisionServices(specs, { ...o, sleep: async () => {}, pollMs: 0 }),
    recordRunId: () => {},
    allocatePort: async () => ++nextPort,
    sandboxAvailable: () => ({ ok: true }),
    sandboxProfile: (o) => `(version 1)\n; ${JSON.stringify(o.network)}\n`,
    runSandboxed: async () => ({ code: 0, timedOut: false }),
    startSandboxed: (argv, o) => { const name = argv[1].replace('.js', ''); log.push(['start', name, o]); return { pid: 0, pgid: 0, name, up: true }; },
    waitReady: async () => true,
    alive: (h) => !!h?.up,
    stopApp: async (h) => { h.up = false; },
    portInUse: async () => false,
    survivors: async () => 0,
    runApiScenario: async () => ({ status: 'pass' }),
    browserStatus: () => ({ ok: true }),
    recordGroup: () => {}, forgetGroup: () => {}, recordMarker: () => {}, registerExitCleanup: () => () => {}, // fake docker: no real exit-time docker call
    makeRunTemp: () => fs.mkdtempSync(path.join(w.fhReal, 'tmp-')),
    serverArgv: () => ['/bin/echo'], profileText: () => '(version 1)\n',
    runUiScenario: async (sc, ctx) => {
      const { seams: ss, ...rest } = ctx;
      const brun = ss.makeRunTemp(); ss.recordMarker(brun);
      const profileText = ss.profileText({ brun, port: ctx.port, ...(ctx.connectPorts ? { ports: ctx.connectPorts } : {}) });
      log.push(['ui', sc.id, rest, profileText]);
      ss.removeRunTemp(brun);
      return { status: 'pass' };
    },
    ...over,
  };
  return { s, log, docker };
}
const of = (log, k) => log.filter((e) => e[0] === k);

test('the multi-process refusal is lifted: ui scenarios run, the browser gets the entry and its connected process ports only', async (t) => {
  const w = world(t, { app: multiApp(['api', 'postgres']) }); // postgres named in connects: a service, so never a browser port
  const { s, log, docker } = seams(w);
  const r = await VF.verifyFeature(w.args(), s);
  assert.equal(r.verdict, 'pass', JSON.stringify(r.doc?.results));
  const uis = of(log, 'ui');
  assert.equal(uis.length, 2, 'two sessions for the one scenario');
  const starts = of(log, 'start');
  for (let k = 0; k < uis.length; k++) {
    const ctx = uis[k][2];
    const run = starts.slice(k * 3, k * 3 + 3); // api, (worker), web in start order; find by name
    const portOf = (n) => Number(run.find((x) => x[1] === n)[2].env.PORT);
    const pg = Number(/127\.0\.0\.1:(\d+)\/app$/.exec(run.find((x) => x[1] === 'api')[2].env.DATABASE_URL)[1]);
    const redis = Number(/127\.0\.0\.1:(\d+)$/.exec(run.find((x) => x[1] === 'api')[2].env.REDIS_URL)[1]);
    assert.deepEqual(ctx.connectPorts, [portOf('web'), portOf('api')], 'exactly the entry port then the connected api port');
    assert.deepEqual(ctx.allowedOrigins, [`http://127.0.0.1:${portOf('web')}`, `http://127.0.0.1:${portOf('api')}`]);
    assert.equal(ctx.origin, `http://127.0.0.1:${portOf('web')}`);
    assert.equal(ctx.startUrl, `http://127.0.0.1:${portOf('web')}/`);
    for (const forbidden of [pg, redis, portOf('worker'), 2375, 2376]) {
      assert.ok(!ctx.connectPorts.includes(forbidden), `port ${forbidden} is not a browser port`);
      assert.ok(!ctx.allowedOrigins.some((o) => o.endsWith(`:${forbidden}`)), `origin :${forbidden} is not allowed`);
    }
    assert.ok(![pg, redis].includes(ctx.port));
    assert.ok(!JSON.stringify(ctx).includes(String(pg)) && !JSON.stringify(ctx).includes(String(redis)), 'the evaluator context never carries a service port');
  }
  assert.equal([...docker.containers.values()].filter((c) => c.labels['factory.run']).length, 0);
});

test('default connects (omitted): the entry reaches every other process, still no service', async (t) => {
  const w = world(t);
  const { s, log } = seams(w);
  await VF.verifyFeature(w.args(), s);
  const ctx = of(log, 'ui')[0][2];
  assert.equal(ctx.connectPorts.length, 3, 'web, api and worker');
  assert.equal(new Set(ctx.connectPorts).size, 3);
  assert.deepEqual(ctx.allowedOrigins, ctx.connectPorts.map((p) => `http://127.0.0.1:${p}`));
});

test('browserProfileText and browserServerArgv carry exactly the given ports and origins; the legacy single port is unchanged', (t) => {
  const root = fs.realpathSync(tmpDir('infra-ui-b-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prev = process.env.FACTORY_HOME; process.env.FACTORY_HOME = path.join(root, 'fh');
  t.after(() => { if (prev === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = prev; });
  const b = path.join(root, 'fh', 'tmp', 'abc'); fs.mkdirSync(b, { recursive: true });
  const tools = { dir: '/tools', shellPath: '/shell', nodeBin: '/node', mcpEntry: '/mcp.js', browsersPath: '/pw' };
  const text = BR.browserProfileText({ brun: b, ports: [41001, 41002], tools });
  assert.match(text, /41001/); assert.match(text, /41002/); assert.ok(!/2375|2376/.test(text));
  const one = BR.browserProfileText({ brun: b, port: 41001, tools });
  assert.match(one, /41001/); assert.ok(!/41002/.test(one));
  const bs = '/tmp/b';
  const argv = BR.browserServerArgv({ tools, profileText: text, brun: bs, origin: 'http://127.0.0.1:41001', origins: ['http://127.0.0.1:41001', 'http://127.0.0.1:41002'], viewport: 'desktop' });
  assert.equal(argv[argv.indexOf('--allowed-origins') + 1], 'http://127.0.0.1:41001;http://127.0.0.1:41002');
  const legacy = BR.browserServerArgv({ tools, profileText: text, brun: bs, origin: 'http://127.0.0.1:41001', viewport: 'desktop' });
  assert.equal(legacy[legacy.indexOf('--allowed-origins') + 1], 'http://127.0.0.1:41001');
  assert.throws(() => BR.browserServerArgv({ tools, profileText: text, brun: bs, origin: 'http://x', origins: ['http://127.0.0.1:1', 'https://evil.example'], viewport: 'desktop' }), /http origin/);
});

// ---- lint -----------------------------------------------------------------------------------------------------------------------
const crit = (contract = []) => ({ ok: true, errors: [], ac: [{ id: 'AC-1' }], ec: [], er: [], contract, cliContract: [], uiContract: [] });
const lintDoc = (s, opts, c = crit()) => SC.lintScenarios({ criteria_hash: 'sha256:abc', canary: CANARY, scenarios: [s] }, c, 'sha256:abc', opts);
const uiLit = (text) => ({ id: 'S-1', covers: ['AC-1'], kind: 'ui', steps: [text], expect: [`Shows ${CANARY}`] });

test('lint: under app.processes a literal localhost or 127.0.0.1 port is rejected with the rule name, in every kind and field', () => {
  for (const s of [uiLit('Open http://localhost:4000/x'), uiLit('Go to 127.0.0.1:3000'), { ...uiLit('ok'), expect: [`Shows ${CANARY} at localhost:80`] }]) {
    const r = lintDoc(s, { multiProcess: true });
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => /S-1/.test(p) && /literal-port/.test(p)), r.problems.join('|'));
    assert.ok(!r.problems.join('|').includes('4000'), 'the lint never echoes the scenario text');
  }
  const api = { id: 'S-1', covers: ['AC-1'], kind: 'api', request: { method: 'GET', path: '/x', headers: { referer: 'http://localhost:4000/x' } }, assert: [{ status: 200 }, { body: CANARY }] };
  assert.ok(lintDoc(api, { multiProcess: true }, crit([{ method: 'GET', path: '/x', segs: ['x'], params: false }])).problems.some((p) => /literal-port/.test(p)));
  assert.equal(lintDoc(uiLit('Open the list page'), { multiProcess: true }).problems.some((p) => /literal-port/.test(p)), false);
});

test('lint (R4): a legacy single-process set with a literal URL keeps linting exactly as before', () => {
  const s = uiLit('Open http://localhost:4000/x');
  const legacy = lintDoc(s);
  assert.equal(legacy.problems.some((p) => /literal-port/.test(p)), false);
  assert.equal(lintDoc(s, { multiProcess: false }).problems.some((p) => /literal-port/.test(p)), false);
  assert.deepEqual(lintDoc(uiLit('Open the list page')), { ok: true, problems: [] });
});
