// Phase 1c Task 8: verifyFeature with services (fake docker) and several processes (fake sandbox seams).
// (a) phase order, (b) migrate failure is blocked, (c) a readiness timeout is blocked, (d) InfraFault retry and the driver's hold
// rule, (e) after-phase checks fail closed (process ports, service ports on ::1, labeled containers), (f) per-process profiles and
// env (R12: refreshed after every redis restart), R8 (both loopbacks before each start), R14 (Docker unreachable refuses; the run id
// is recorded before any container starts). The legacy single-process path is covered by the existing verify suites (g).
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
const DRV = await lib('driver.mjs');
const VD = await lib('verdict.mjs');
const PLAN = await lib('infraplan.mjs');

const VCH = `sha256:${'4'.repeat(64)}`;
const D = `sha256:${'a'.repeat(64)}`;
const rawGit = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8', env: GS.gitEnv() });

const scenarios = (n = 1) => ({
  feature: 'FEATURE-001', criteria_hash: VCH, canary: 'fx-c1c1c1',
  scenarios: Array.from({ length: n }, (_, i) => ({ id: `S-${i + 1}`, covers: [`AC-${i + 1}`], kind: 'api', request: { method: 'GET', path: '/api/items' }, assert: [{ status: 200 }] })),
});

const multiApp = (over = {}) => ({
  setup: ['npm', 'ci'],
  services: { postgres: { image: `postgres@${D}`, version: '17' }, redis: { image: `redis@${D}`, version: '7' } },
  migrate: { argv: ['node', 'migrate.js'], env: { DATABASE_URL: '{postgres.owner_url}' } },
  seed: { argv: ['node', 'seed.js'], env: { DATABASE_URL: '{postgres.owner_url}', REDIS_URL: '{redis.url}' } },
  processes: [
    { name: 'api', start: ['node', 'api.js'], ready: { url: 'http://127.0.0.1:{port}/health' }, env: { DATABASE_URL: '{postgres.app_url}', REDIS_URL: '{redis.url}', PORT: '{port}' }, connects: ['postgres', 'redis'] },
    { name: 'web', start: ['node', 'web.js'], depends_on: ['api'], entry: true, ready: { url: 'http://127.0.0.1:{port}/' }, env: { API_URL: '{process.api.url}', PORT: '{port}' } },
  ],
  env_example: '.env.example',
  ...over,
});

function world(t, { app = multiApp(), docs = scenarios() } = {}) {
  const root = fs.realpathSync(tmpDir('infra-verify-'));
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
  const wt = path.join(fs.realpathSync(fh), 'work', 'o__r', `FEATURE-001-${sha}`);
  const args = (over = {}) => ({ repoKey: 'o__r', id: 'FEATURE-001', sha, baseRef: 'refs/remotes/origin/main', config, scenarios: docs, criteriaHash: VCH, git, ...over });
  return { root, fh, clone, sha, config, wt, args };
}

// Fake sandbox + fake docker. The log is the phase order; `busy` is a set of "port@host" listeners.
function seams({ docker = createFakeDocker(), log = [], ready = () => true, phase = () => ({ code: 0, timedOut: false }), busy = new Set(), onScenario = () => {}, over = {} } = {}) {
  const procs = [];
  let nextPort = 41000;
  const kindOf = (argv) => (argv.includes('migrate.js') ? 'migrate' : argv.includes('seed.js') ? 'seed' : argv[0] === 'npm' ? 'setup' : 'stop-cmd');
  const wrapped = async (argv, o) => {
    const input = String(o?.input ?? '');
    if (argv[0] === 'run') log.push(['provision', argv.find((a) => a.includes('@sha256:')).split('@')[0]]);
    else if (argv[0] === 'restart') log.push(['restart']);
    else if (/CREATE DATABASE "app_template" TEMPLATE/.test(input)) log.push(['snapshot']);
    else if (/CREATE DATABASE "app" TEMPLATE/.test(input)) log.push(['clone']);
    else if (/SELECT count\(\*\) FROM pg_db_role_setting/.test(input)) log.push(['assertClean']);
    else if (argv[0] === 'rm') log.push(['rm']);
    return docker.docker(argv, o);
  };
  const s = {
    docker: wrapped,
    provision: (specs, o) => SVC.provisionServices(specs, { ...o, sleep: async () => {}, pollMs: 0 }),
    recordRunId: (id) => log.push(['runId', id]),
    allocatePort: async () => ++nextPort,
    sandboxAvailable: () => ({ ok: true }),
    sandboxProfile: (o) => { log.push(['profile', o.network]); return `(version 1)\n; ${JSON.stringify(o.network)}\n`; },
    runSandboxed: async (argv, o) => { const k = kindOf(argv); log.push([k, argv, o]); return phase(k, argv, o); },
    startSandboxed: (argv, o) => { const name = argv[1].replace('.js', ''); const g = 7001 + procs.length; const h = { pid: g, pgid: g, name, up: true, argv, o }; procs.push(h); log.push(['start', name, o]); return h; },
    recordGroup: (g) => log.push(['record', g]),
    registerExitCleanup: (fn) => { log.push(['exitCleanup', fn]); return () => log.push(['unexit']); },
    forgetGroup: (g) => log.push(['forget', g]),
    waitReady: async (r, h) => { log.push(['ready', h.name, r]); return ready(h.name, r); },
    alive: (h) => !!h?.up,
    stopApp: async (h) => { log.push(['stop', h.name]); h.up = false; },
    portInUse: async (port, host) => busy.has(`${port}@${host}`),
    survivors: async () => { log.push(['scan']); return 0; },
    runApiScenario: async (sc, baseUrl) => { log.push(['scenario', sc.id, baseUrl]); await onScenario(sc); return { status: 'pass' }; },
    ...over,
  };
  return { s, log, docker, procs };
}
const of = (log, k) => log.filter((e) => e[0] === k);
const names = (log, keep) => log.filter((e) => keep.includes(e[0])).map((e) => (e[0] === 'start' || e[0] === 'stop' || e[0] === 'ready' ? `${e[0]} ${e[1]}` : e[0] === 'provision' ? `provision ${e[1]}` : e[0]));
const labeled = (docker) => [...docker.containers.values()].filter((c) => c.labels['factory.run']);

// ---- (a) phase order ----------------------------------------------------------------------------------------------------------
test('(a) phase order: provision, setup, migrate, snapshot; per run reset, seed, start in order, ready each, scenario, stop in reverse, after-phase', async (t) => {
  const w = world(t);
  const { s, log, docker } = seams();
  const r = await VF.verifyFeature(w.args(), s);
  assert.equal(r.verdict, 'pass');
  const keep = ['runId', 'provision', 'setup', 'migrate', 'snapshot', 'clone', 'assertClean', 'restart', 'seed', 'start', 'ready', 'scenario', 'stop', 'scan', 'rm'];
  const run = ['clone', 'assertClean', 'restart', 'seed', 'scan', 'start api', 'ready api', 'start web', 'ready web', 'scenario', 'stop web', 'stop api', 'scan'];
  assert.deepEqual(names(log, keep), [
    'runId', 'provision postgres', 'provision redis', 'setup', 'scan', 'migrate', 'scan', 'migrate', 'scan', 'snapshot',
    ...run, ...run,
    'rm', 'rm', 'scan', 'scan', // services removed (reverse order), then the final checks
  ]);
  assert.equal(of(log, 'snapshot').length, 1, 'the template is taken once, after migrate');
  // migrate twice (ruling A1): the second run is the same sandboxed command, profile and env, on the migrated database
  const [m1, m2] = of(log, 'migrate');
  assert.deepEqual(m2[1], m1[1]); assert.deepEqual(m2[2].env, m1[2].env); assert.equal(m2[2].profile, m1[2].profile);
  assert.equal(labeled(docker).length, 0, 'no labeled container is left');
  assert.equal(fs.existsSync(w.wt), false, 'worktree removed');
  // the run id is recorded before the first docker run, and every container carries exactly it
  const runId = of(log, 'runId')[0][1];
  assert.ok(docker.calls.filter((c) => c.argv[0] === 'run').every((c) => c.argv.includes(`factory.run=${runId}`)));
  assert.match(of(log, 'scenario')[0][2], /^http:\/\/127\.0\.0\.1:\d+$/);
});

// ---- (b) migrate failure ---------------------------------------------------------------------------------------------------------
test('(b) a failing migrate yields blocked (family setup), not a hold, not a pass; no process starts and nothing is cloned', async (t) => {
  const w = world(t);
  const { s, log, docker } = seams({ phase: (k) => (k === 'migrate' ? { code: 1, timedOut: false } : { code: 0, timedOut: false }) });
  const r = await VF.verifyFeature(w.args(), s);
  assert.equal(r.verdict, 'fail');
  assert.deepEqual(r.doc.results.map((x) => x.status), ['blocked']);
  assert.equal(of(log, 'start').length, 0);
  assert.equal(of(log, 'clone').length, 0);
  assert.equal(of(log, 'snapshot').length, 0);
  assert.equal(labeled(docker).length, 0);
  // the brief is the api sentence only: no infra detail
  assert.deepEqual(r.brief, [`AC-1: ${VF.API_SYMPTOM}`]);
  // a migrate timeout is the same
  const w2 = world(t);
  const b = seams({ phase: (k) => (k === 'migrate' ? { code: null, timedOut: true } : { code: 0, timedOut: false }) });
  const r2 = await VF.verifyFeature(w2.args(), b.s);
  assert.deepEqual(r2.doc.results.map((x) => x.status), ['blocked']);
});

// ---- migrate twice (controller ruling A1) -----------------------------------------------------------------------------------------
// A migration that fails when it runs again on an already migrated database is a defect of the feature (FEATURE-031's idempotency
// rule; bench case i06): the verdict is fail with one fixed brief line, never blocked/setup (an environment hold) and never a pass.
test('A1: a second app.migrate that fails or times out: fail verdict, scenarios not run, the fixed brief line (also rebuilt from the stored verdict)', async (t) => {
  for (const second of [{ code: 1, timedOut: false }, { code: null, timedOut: true }]) {
    const w = world(t);
    let n = 0;
    const { s, log, docker } = seams({ phase: (k) => (k === 'migrate' && ++n === 2 ? second : { code: 0, timedOut: false }) });
    const r = await VF.verifyFeature(w.args(), s);
    assert.equal(r.verdict, 'fail');
    assert.equal(of(log, 'migrate').length, 2);
    assert.equal(of(log, 'snapshot').length, 0, 'no snapshot of a database the second migrate may have left half changed');
    assert.equal(of(log, 'start').length, 0); assert.equal(of(log, 'scenario').length, 0);
    assert.deepEqual(r.doc.results.map((x) => x.status), ['blocked']);
    assert.equal(r.doc.migrate_rerun, 'fail');
    assert.deepEqual(r.brief, [VF.MIGRATE_RERUN_SYMPTOM]);
    assert.equal(labeled(docker).length, 0);
    // the factory rebuilds the brief from the stored verdict (after a restart too): same line
    const stored = VD.readVerdict('o__r', 'FEATURE-001', w.sha);
    assert.equal(stored?.migrate_rerun, 'fail');
    assert.deepEqual(VF.verdictBrief(stored, w.args().scenarios), [VF.MIGRATE_RERUN_SYMPTOM]);
  }
  // a first migrate that fails is unchanged (blocked, the api sentence; no second run)
  const w = world(t);
  const { s, log } = seams({ phase: (k) => (k === 'migrate' ? { code: 1, timedOut: false } : { code: 0, timedOut: false }) });
  const r = await VF.verifyFeature(w.args(), s);
  assert.equal(of(log, 'migrate').length, 1);
  assert.equal(Object.hasOwn(r.doc, 'migrate_rerun'), false);
  assert.deepEqual(VF.verdictBrief(r.doc, w.args().scenarios), [`AC-1: ${VF.API_SYMPTOM}`]);
});

test('A1: the verdict file accepts migrate_rerun only as "fail" on a fail verdict', () => {
  const doc = { feature: 'FEATURE-001', sha: 'a'.repeat(40), scenarios_hash: D, criteria_hash: VCH, results: [{ id: 'S-1', covers: ['AC-1'], status: 'blocked', flaky: false }], verdict: 'fail', at: new Date().toISOString() };
  assert.equal(VD.validVerdict(doc), true);
  assert.equal(VD.validVerdict({ ...doc, migrate_rerun: 'fail' }), true);
  assert.equal(VD.validVerdict({ ...doc, migrate_rerun: 'pass' }), false);
  assert.equal(VD.validVerdict({ ...doc, migrate_rerun: true }), false);
  const pass = { ...doc, results: [{ ...doc.results[0], status: 'pass' }], verdict: 'pass' };
  assert.equal(VD.validVerdict(pass), true);
  assert.equal(VD.validVerdict({ ...pass, migrate_rerun: 'fail' }), false, 'never on a pass');
  assert.equal(VD.validVerdict({ ...doc, other: 1 }), false, 'no other key');
});

// ---- (c) readiness timeout -------------------------------------------------------------------------------------------------------
test('(c) a process readiness timeout is blocked, not an InfraFault; later processes are not started; started ones are stopped', async (t) => {
  const w = world(t);
  const { s, log, docker } = seams({ ready: (name) => name !== 'api' });
  const r = await VF.verifyFeature(w.args(), s);
  assert.equal(r.verdict, 'fail');
  assert.deepEqual(r.doc.results.map((x) => x.status), ['blocked']);
  assert.equal(of(log, 'start').filter((e) => e[1] === 'web').length, 0, 'web never starts when api is not ready');
  assert.equal(of(log, 'stop').length, of(log, 'start').length);
  assert.equal(of(log, 'scenario').length, 0);
  assert.equal(labeled(docker).length, 0);
  // a process that dies during the scenario: blocked too
  const w2 = world(t);
  const b = seams({ onScenario: () => { b.procs.filter((p) => p.name === 'api').at(-1).up = false; } });
  const r2 = await VF.verifyFeature(w2.args(), b.s);
  assert.deepEqual(r2.doc.results.map((x) => x.status), ['blocked']);
  // a failing seed: blocked
  const w3 = world(t);
  const c = seams({ phase: (k) => (k === 'seed' ? { code: 2, timedOut: false } : { code: 0, timedOut: false }) });
  const r3 = await VF.verifyFeature(w3.args(), c.s);
  assert.deepEqual(r3.doc.results.map((x) => x.status), ['blocked']);
  assert.equal(of(c.log, 'start').length, 0);
});

// ---- (d) InfraFault --------------------------------------------------------------------------------------------------------------
test('(d) a provisioning failure is an InfraFault, retried once from fresh state (a new run id), then thrown; nothing is left', async (t) => {
  const w = world(t);
  const docker = createFakeDocker({ failRun: ['redis'] });
  const { s, log } = seams({ docker });
  const e = await VF.verifyFeature(w.args(), s).catch((x) => x);
  assert.ok(e instanceof SVC.InfraFault, String(e?.stack ?? e));
  const ids = of(log, 'runId').map((x) => x[1]);
  assert.equal(ids.length, 2, 'two attempts');
  assert.notEqual(ids[0], ids[1], 'each attempt has its own run id');
  assert.equal(of(log, 'setup').length, 0, 'no builder phase ran against a service that never came up');
  assert.equal(labeled(docker).length, 0);
  assert.equal(fs.existsSync(w.wt), false, 'worktree removed');
  // a fault the retry recovers from: the verdict is the second attempt's
  const w2 = world(t);
  const d2 = createFakeDocker({ failRun: ['redis'] });
  let n = 0;
  const b = seams({ docker: d2, over: { provision: async (specs, o) => { if (++n === 2) d2.cfg.failRun.clear(); return SVC.provisionServices(specs, { ...o, sleep: async () => {}, pollMs: 0 }); } } });
  const r = await VF.verifyFeature(w2.args(), b.s);
  assert.equal(r.verdict, 'pass');
  assert.equal(labeled(d2).length, 0);
});

// I1: once a builder phase ran against the services, a service fault is the builder's outcome (blocked), not an InfraFault hold.
test('(d) a service that dies or cannot be reset mid-run (after builder phases) makes that run blocked, not an InfraFault', async (t) => {
  // postgres killed during run 1's scenario: run 2's clone fails -> run 2 blocked; the set fails (a fix round, never a hold)
  const w = world(t);
  const docker = createFakeDocker();
  let n = 0;
  const { s, log } = seams({ docker, over: { runApiScenario: async () => { if (++n === 1) labeled(docker).find((c) => c.service === 'postgres').status = 'exited'; return { status: 'pass' }; } } });
  const r = await VF.verifyFeature(w.args(), s);
  assert.equal(r.verdict, 'fail');
  assert.equal(r.doc.results[0].status, 'fail'); assert.equal(r.doc.results[0].flaky, true, 'pass then blocked');
  assert.equal(of(log, 'runId').length, 1, 'not retried as infra');
  assert.equal(of(log, 'start').length, 2, 'run 2 started nothing');
  assert.equal(r.service_faults.length, 1); assert.match(r.service_faults[0], /cloneFromTemplate/);
  assert.deepEqual(r.brief, [`AC-1: ${VF.API_SYMPTOM}`], 'the cause never reaches the brief');
  assert.equal(labeled(docker).length, 0);
  // a redis restart that fails after run 1: the same
  const w2 = world(t);
  const d2 = createFakeDocker();
  const b = seams({ docker: d2, over: { runApiScenario: async () => { d2.cfg.restartFails = true; return { status: 'pass' }; } } });
  const r2 = await VF.verifyFeature(w2.args(), b.s);
  assert.equal(r2.verdict, 'fail');
  assert.equal(of(b.log, 'runId').length, 1);
  assert.match(r2.service_faults[0], /redis restart/);
});

test('(d) a reset fault stays an InfraFault before any builder phase, or when a re-probe shows Docker unreachable', async (t) => {
  // no migrate: run 1's clone is the first touch of the services; it faults -> InfraFault, retried once, thrown
  const app = multiApp(); delete app.migrate;
  const w = world(t, { app });
  const docker = createFakeDocker(); docker.cfg.pgFail = /CREATE DATABASE "app" TEMPLATE/;
  const { s, log } = seams({ docker });
  const e = await VF.verifyFeature(w.args(), s).catch((x) => x);
  assert.ok(e instanceof SVC.InfraFault, String(e?.stack ?? e));
  assert.equal(of(log, 'runId').length, 2);
  assert.equal(of(log, 'seed').length, 0);
  assert.equal(labeled(docker).length, 0);
  // after builder phases, but `docker version` now fails: a driver-side fault (the retry then refuses: Docker unreachable)
  const w2 = world(t);
  const d2 = createFakeDocker();
  let down = false;
  const wrap = { docker: async (argv, o) => (down && argv[0] === 'version' ? { code: 1, stdout: '', stderr: 'Cannot connect' } : d2.docker(argv, o)), calls: d2.calls, containers: d2.containers, add: d2.add, cfg: d2.cfg };
  const b = seams({ docker: wrap, over: { runApiScenario: async () => { d2.cfg.restartFails = true; down = true; return { status: 'pass' }; } } });
  const e2 = await VF.verifyFeature(w2.args(), b.s).catch((x) => x);
  assert.ok(e2 instanceof Error);
  assert.equal(e2.code, VF.DOCKER_UNREACHABLE, String(e2?.message));
  assert.equal(of(b.log, 'runId').length, 1, 'the first attempt threw an InfraFault; the retry refused before a run id');
});

test('(b) a template snapshot fault after migrate blocks the set like a failed setup; without a migrate it is an InfraFault', async (t) => {
  const w = world(t);
  const docker = createFakeDocker(); docker.cfg.pgFail = /CREATE DATABASE "app_template"/;
  const { s, log } = seams({ docker });
  const r = await VF.verifyFeature(w.args(), s);
  assert.deepEqual(r.doc.results.map((x) => x.status), ['blocked']);
  assert.equal(of(log, 'start').length, 0);
  assert.equal(of(log, 'runId').length, 1);
  assert.match(r.service_faults[0], /snapshotTemplate/);
  const app = multiApp(); delete app.migrate;
  const w2 = world(t, { app });
  const d2 = createFakeDocker(); d2.cfg.pgFail = /CREATE DATABASE "app_template"/;
  const b = seams({ docker: d2 });
  const e = await VF.verifyFeature(w2.args(), b.s).catch((x) => x);
  assert.ok(e instanceof SVC.InfraFault);
  assert.equal(of(b.log, 'runId').length, 2);
});

test('I2: an InfraFault with something left behind is a plain escape error (cause: the fault), never retried or held as infra', async (t) => {
  const app = multiApp(); delete app.migrate;
  const w = world(t, { app });
  const docker = createFakeDocker();
  docker.cfg.pgFail = /CREATE DATABASE "app_template"/;
  const provision = async (specs, o) => { const h = await SVC.provisionServices(specs, { ...o, sleep: async () => {}, pollMs: 0 }); for (const c of labeled(docker)) docker.cfg.rmFails.add(c.id); return h; };
  const { s, log } = seams({ docker, over: { provision } });
  const e = await VF.verifyFeature(w.args(), s).catch((x) => x);
  assert.ok(e instanceof Error);
  assert.ok(!(e instanceof SVC.InfraFault), 'not an InfraFault');
  assert.ok(e.cause instanceof SVC.InfraFault, 'the fault is the cause');
  assert.match(e.message, /could not be removed/);
  assert.equal(of(log, 'runId').length, 1, 'not retried');
});

test('(d) driver: an infra fault holds (kind infra) at most twice; the third verification is refused and the feature waits for a person', () => {
  const f = (n) => ({ id: 'FEATURE-001', state: 'ci_passed', ci_sha: 'a'.repeat(40), infra_holds: n });
  const last = { step: 'verify', kind: 'infra_fault' };
  assert.ok(DRV.RESULTS.verify.includes('infra_fault'));
  for (const n of [0, 1]) {
    const a = DRV.nextAction(f(n), last);
    assert.equal(a.do, 'hold'); assert.equal(a.kind, 'infra');
  }
  assert.equal(DRV.nextAction(f(1), null).do, 'verify', 'after one hold a person released, verification runs again');
  const third = DRV.nextAction(f(2), null);
  assert.equal(third.do, 'hold', 'the third attempt is refused');
  assert.equal(third.kind, 'infra_limit');
  assert.equal(DRV.nextAction(f(2), last).do, 'hold');
  assert.equal(DRV.nextAction({ ...f(0), infra_holds: -1 }, last).kind, 'limits', 'an unknown counter holds (limits)');
  // a restart of a ci_passed feature with two holds is refused the same way
  const facts = { orphans_alive: 0, leftover_worktrees: 0, resumes: 0, pr_exists: true, pr_head: 'a'.repeat(40), verdict: 'absent' };
  assert.equal(DRV.resumeAction(f(2), facts).do, 'hold');
  assert.equal(DRV.resumeAction(f(0), facts).do, 'verify');
  // M2: Docker unreachable has its own hold text
  const d = DRV.nextAction(f(0), { step: 'verify', kind: 'docker_unreachable' });
  assert.equal(d.do, 'hold'); assert.equal(d.kind, 'docker'); assert.match(d.reason, /Docker is not reachable/);
});

// ---- R14: docker unreachable, run id recorded ------------------------------------------------------------------------------------
test('R14: services configured and Docker unreachable: refuse to verify before any worktree or container; recordRunId is required', async (t) => {
  const w = world(t);
  const { s, log } = seams({ docker: createFakeDocker({ daemonDown: true }) });
  await assert.rejects(VF.verifyFeature(w.args(), s), (e) => /Docker is not reachable/.test(e.message) && e.code === VF.DOCKER_UNREACHABLE && !(e instanceof SVC.InfraFault));
  assert.equal(of(log, 'setup').length, 0);
  assert.equal(fs.existsSync(w.wt), false);
  const w2 = world(t);
  const b = seams();
  delete b.s.recordRunId;
  await assert.rejects(VF.verifyFeature(w2.args(), b.s), /recordRunId/);
  assert.equal(b.docker.calls.filter((c) => c.argv[0] === 'run').length, 0);
});

// ---- (e) after-phase checks ------------------------------------------------------------------------------------------------------
test('(e) a process port still listening after the stop fails closed (escape): worktree kept, services removed', async (t) => {
  const w = world(t);
  const busy = new Set();
  let apiPort = null;
  const { s, docker } = seams({ busy, over: {} });
  const start = s.startSandboxed;
  s.startSandboxed = (argv, o) => { const h = start(argv, o); if (h.name === 'api') apiPort = Number(o.env.PORT); return h; };
  const stop = s.stopApp;
  s.stopApp = async (h) => { await stop(h); if (h.name === 'api') busy.add(`${apiPort}@::1`); };
  const e = await VF.verifyFeature(w.args(), s).catch((x) => x);
  assert.ok(e instanceof Error && !(e instanceof SVC.InfraFault), String(e));
  assert.match(e.message, /still running or listening/);
  assert.ok(fs.existsSync(w.wt), 'worktree kept on an escape');
  assert.equal(labeled(docker).length, 0, 'service containers are still removed');
});

test('(e) a listener on ::1 at a service port fails closed; the 127.0.0.1 one is exempt only as the recorded container', async (t) => {
  const w = world(t);
  const busy = new Set();
  const docker = createFakeDocker();
  const { s } = seams({ docker, busy, over: { runApiScenario: async () => { const pg = labeled(docker).find((c) => c.service === 'postgres'); busy.add(`${pg.ports['5432']}@::1`); return { status: 'pass' }; } } });
  const e = await VF.verifyFeature(w.args(), s).catch((x) => x);
  assert.ok(e instanceof Error);
  assert.match(e.message, /still running or listening/);
  assert.equal(labeled(docker).length, 0);
});

test('(e) an extra container labeled with this run id fails closed (only recorded container ids are exempt)', async (t) => {
  const w = world(t);
  const docker = createFakeDocker();
  const { s, log } = seams({ docker, over: { runApiScenario: async () => { docker.add({ labels: { 'factory.run': of(log, 'runId')[0][1] } }); return { status: 'pass' }; } } });
  const e = await VF.verifyFeature(w.args(), s).catch((x) => x);
  assert.ok(e instanceof Error);
  assert.match(e.message, /a container labeled with this verification's run id that the driver did not start exists after the app/);
  assert.ok(!(e instanceof SVC.InfraFault));
  assert.ok(fs.existsSync(w.wt), 'worktree kept');
});

test('(e) a service container that cannot be removed at the end fails closed: no verdict is returned', async (t) => {
  const w = world(t);
  const docker = createFakeDocker();
  const { s } = seams({ docker, over: { runApiScenario: async () => { for (const c of labeled(docker)) docker.cfg.rmFails.add(c.id); return { status: 'pass' }; } } });
  const e = await VF.verifyFeature(w.args(), s).catch((x) => x);
  assert.ok(e instanceof Error, 'throws');
  assert.ok(!(e instanceof SVC.InfraFault), 'a plain escape, never an infra hold');
  assert.match(e.message, /service containers of this verification could not be removed/);
  assert.ok(labeled(docker).length > 0);
  const vfile = VD.verdictPath('o__r', 'FEATURE-001', w.sha);
  assert.equal(fs.existsSync(vfile), false, 'no verdict file is written');
});

test('M4: phase networks (migrate, seed, stop) refuse Docker daemon ports and bad ports; nothing to connect is none', () => {
  assert.equal(PLAN.phaseNetwork([]), 'none');
  assert.deepEqual(PLAN.phaseNetwork([5, 5, 6]), { localhostPorts: { bind: [], connect: [5, 6] } });
  for (const p of [2375, 2376]) assert.throws(() => PLAN.phaseNetwork([p]), /Docker daemon port/);
  assert.throws(() => PLAN.phaseNetwork([0]), /1-65535/);
});

test('R8: a foreign listener on ::1 or 127.0.0.1 at a process port, or on ::1 at a service port, refuses the next start', async (t) => {
  for (const host of ['::1', '127.0.0.1']) {
    const w = world(t);
    const busy = new Set();
    // the listener appears after allocation (during app.setup) on the first allocated process port
    const { s, log } = seams({ busy, phase: (k) => { if (k === 'setup') busy.add(`41001@${host}`); return { code: 0, timedOut: false }; } });
    const e = await VF.verifyFeature(w.args(), s).catch((x) => x);
    assert.ok(e instanceof Error, host);
    assert.match(e.message, /still running or listening|in use/, host);
    assert.equal(of(log, 'start').length, 0, host);
  }
  // a service port on ::1, taken during migrate: refused before the seed (the 127.0.0.1 side is the container's own)
  const w = world(t);
  const busy = new Set();
  const docker = createFakeDocker();
  const { s, log } = seams({ docker, busy, phase: (k) => { if (k === 'migrate') { for (const c of labeled(docker)) busy.add(`${Object.values(c.ports)[0]}@::1`); } return { code: 0, timedOut: false }; } });
  const e = await VF.verifyFeature(w.args(), s).catch((x) => x);
  assert.ok(e instanceof Error);
  assert.equal(of(log, 'seed').length, 0);
  assert.equal(of(log, 'start').length, 0);
});

// allocation skips a port that is busy on either loopback when it is picked
test('R8: allocation skips ports already in use on either loopback', async (t) => {
  const w = world(t);
  const busy = new Set(['41001@::1', '41002@127.0.0.1']);
  const { s, log } = seams({ busy });
  const r = await VF.verifyFeature(w.args(), s);
  assert.equal(r.verdict, 'pass');
  const ports = of(log, 'start').map((x) => Number(x[2].env.PORT));
  assert.ok(!ports.includes(41001) && !ports.includes(41002), String(ports));
});

test('R8: a process port that a service was published on (Docker picks from the same range) is moved, never shared', async (t) => {
  const w = world(t);
  const docker = createFakeDocker(); // the fake publishes postgres on 49153 first
  let n = 0;
  const { s, log } = seams({ docker, over: { allocatePort: async () => (++n === 1 ? 49153 : 42000 + n) } });
  const r = await VF.verifyFeature(w.args(), s);
  assert.equal(r.verdict, 'pass');
  for (const st of of(log, 'start')) assert.notEqual(Number(st[2].env.PORT), 49153, st[1]);
});

// ---- (f) profiles and env ----------------------------------------------------------------------------------------------------------
test('(f) each process gets its own profile (bind its port, connect its list); web has no connect right to postgres; R12 refreshes after restart', async (t) => {
  const w = world(t);
  const docker = createFakeDocker();
  const { s, log } = seams({ docker });
  await VF.verifyFeature(w.args(), s);
  const starts = of(log, 'start');
  assert.equal(starts.length, 4);
  const profiles = of(log, 'profile').map((x) => x[1]);
  const runs = [starts.slice(0, 2), starts.slice(2, 4)];
  const redisPorts = [];
  for (const [api, web] of runs) {
    const apiPort = Number(api[2].env.PORT); const webPort = Number(web[2].env.PORT);
    assert.notEqual(apiPort, webPort);
    const pgPort = Number(/127\.0\.0\.1:(\d+)\/app$/.exec(api[2].env.DATABASE_URL)[1]);
    const redisPort = Number(/127\.0\.0\.1:(\d+)$/.exec(api[2].env.REDIS_URL)[1]);
    redisPorts.push(redisPort);
    assert.ok(profiles.some((n) => JSON.stringify(n) === JSON.stringify({ localhostPorts: { bind: [apiPort], connect: [pgPort, redisPort] } })), JSON.stringify(profiles));
    assert.ok(profiles.some((n) => JSON.stringify(n) === JSON.stringify({ localhostPorts: { bind: [webPort], connect: [apiPort] } })));
    assert.ok(!profiles.some((n) => n?.localhostPorts?.bind?.[0] === webPort && n.localhostPorts.connect.includes(pgPort)), 'web cannot reach postgres');
    // env: runtime processes get the app_user URL only; web gets api's URL
    assert.match(api[2].env.DATABASE_URL, /^postgres:\/\/app_user:/);
    assert.equal(web[2].env.API_URL, `http://127.0.0.1:${apiPort}`);
    assert.equal(web[2].env.DATABASE_URL, undefined);
    for (const st of [api, web]) assert.ok(!Object.values(st[2].env).some((v) => /app_owner|postgres:\/\/postgres:/.test(String(v))), 'no owner or superuser URL in a runtime env');
    assert.equal(api[2].env.HOST, '127.0.0.1');
    assert.equal(api[2].env.FOO, 'base', 'env example from the base ref');
  }
  assert.notEqual(redisPorts[0], redisPorts[1], 'R12: the redis restart moved the port and the env and profile followed it');
  // migrate and seed get the owner URL; migrate may reach postgres only
  const mig = of(log, 'migrate')[0][2];
  assert.match(mig.env.DATABASE_URL, /^postgres:\/\/app_owner:/);
  const seed = of(log, 'seed');
  assert.match(seed[0][2].env.DATABASE_URL, /^postgres:\/\/app_owner:/);
  assert.match(seed[1][2].env.REDIS_URL, new RegExp(`:${redisPorts[1]}$`));
  const pg = /127\.0\.0\.1:(\d+)\/app$/.exec(mig.env.DATABASE_URL)[1];
  assert.ok(profiles.some((n) => JSON.stringify(n) === JSON.stringify({ localhostPorts: { bind: [], connect: [Number(pg)] } })), 'migrate: postgres only');
  // a process that names postgres explicitly gets it
  const w2 = world(t, { app: multiApp({ processes: [multiApp().processes[0], { ...multiApp().processes[1], connects: ['api', 'postgres'] }] }) });
  const b = seams();
  await VF.verifyFeature(w2.args(), b.s);
  const web2 = of(b.log, 'start').find((x) => x[1] === 'web');
  const wp = Number(web2[2].env.PORT);
  const pr = of(b.log, 'profile').map((x) => x[1]).find((n) => n?.localhostPorts?.bind?.[0] === wp);
  assert.equal(pr.localhostPorts.connect.length, 2);
});

test('(f) no service handle is spread into a process env or the result (adminUrl and adminPassword never leak)', async (t) => {
  const w = world(t);
  const docker = createFakeDocker();
  const { s, log } = seams({ docker });
  const r = await VF.verifyFeature(w.args(), s);
  const secrets = labeled(docker).length ? [] : [...docker.calls.filter((c) => c.argv[0] === 'run' && c.opts?.env?.POSTGRES_PASSWORD).map((c) => c.opts.env.POSTGRES_PASSWORD),
    ...docker.calls.filter((c) => c.argv[0] === 'run').map((c) => c.argv[c.argv.indexOf('--requirepass') + 1]).filter((x) => x && x.length >= 32)];
  assert.ok(secrets.length >= 2);
  const text = JSON.stringify([of(log, 'start').map((x) => x[2].env), of(log, 'seed').map((x) => x[2].env), r]);
  for (const sec of secrets) assert.ok(!text.includes(sec), 'a superuser secret leaked');
});

// ---- Task 10: the per-run reset counts (two scenarios) and a dirty cluster state --------------------------------------------------
test('T10: two scenarios: migrate twice and snapshot once per verification; clone, assertClean and redis restart once per scenario run', async (t) => {
  const w = world(t, { docs: scenarios(2) });
  const { s, log, docker } = seams();
  const r = await VF.verifyFeature(w.args(), s);
  assert.equal(r.verdict, 'pass');
  const runs = of(log, 'scenario').length;
  assert.equal(runs, 4, 'two scenarios, two runs each');
  assert.equal(of(log, 'migrate').length, 2, 'migrate runs twice per verification (A1), not per scenario run');
  assert.equal(of(log, 'snapshot').length, 1, 'the template is taken once');
  assert.equal(of(log, 'clone').length, runs, 'one template clone per scenario run');
  assert.equal(of(log, 'assertClean').length, runs, 'assertClean per scenario run');
  assert.equal(of(log, 'restart').length, runs, 'one redis restart per scenario run');
  assert.equal(docker.calls.filter((c) => c.argv[0] === 'restart').length, runs);
  assert.equal(labeled(docker).length, 0);
});

test('T10: a non-empty pg_db_role_setting aborts the run fail-closed: blocked, never a pass and never an infra hold', async (t) => {
  const w = world(t);
  const docker = createFakeDocker();
  const { s, log } = seams({ docker, over: { runApiScenario: async () => { docker.cfg.resetIneffective = true; /* the reset leaves the rows run 1 created */ labeled(docker).find((c) => c.service === 'postgres').pgRoleSettings = 1; return { status: 'pass' }; } } });
  const r = await VF.verifyFeature(w.args(), s);
  assert.notEqual(r.verdict, 'pass');
  assert.equal(r.verdict, 'fail');
  assert.equal(of(log, 'runId').length, 1, 'not retried as infra');
  assert.equal(of(log, 'start').length, 2, 'run 2 started nothing (only run 1 api and web)');
  assert.match(r.service_faults.join('\n'), /pg_db_role_setting is not empty/);
  assert.deepEqual(r.brief, [`AC-1: ${VF.API_SYMPTOM}`], 'the cause never reaches the brief');
  assert.equal(labeled(docker).length, 0);
});

// ---- T4: process groups in the lock (Task 14 crash soak finding) ------------------------------------------------------------------
test('T4: each process group is recorded right after its start (before ready) and forgotten right after its stop', async (t) => {
  const w = world(t);
  const { s, log } = seams();
  const r = await VF.verifyFeature(w.args(), s);
  assert.equal(r.verdict, 'pass');
  const seq = log.filter((e) => ['start', 'record', 'ready', 'stop', 'forget'].includes(e[0])).map((e) => `${e[0]} ${e[1]}`);
  const run = (a, b) => [`start api`, `record ${a}`, `ready api`, `start web`, `record ${b}`, `ready web`, `stop web`, `forget ${b}`, `stop api`, `forget ${a}`];
  assert.deepEqual(seq, [...run(7001, 7002), ...run(7003, 7004)]);
});

test('T4: a stop that does not end the group keeps it recorded (killed by the next start sweep) and fails closed', async (t) => {
  const w = world(t);
  const { s, log } = seams({ over: { stopApp: async (h) => { log.push(['stop', h.name]); if (h.name !== 'web') h.up = false; } } });
  await assert.rejects(VF.verifyFeature(w.args(), s), /did not exit after stop/);
  const forgotten = of(log, 'forget').map((e) => e[1]);
  assert.deepEqual(of(log, 'record').map((e) => e[1]), [7001, 7002]);
  assert.ok(!forgotten.includes(7002), 'the live web group stays recorded');
});

test('T4: a failed lock write for a process group stops the group just started and ends verification (no verdict)', async (t) => {
  const w = world(t);
  const { s, log, procs } = seams({ over: { recordGroup: (g) => { if (g === 7002) throw new Error('LOCK_LOST'); log.push(['record', g]); } } });
  await assert.rejects(VF.verifyFeature(w.args(), s), /could not be recorded in the lock/);
  assert.equal(of(log, 'ready').filter((e) => e[1] === 'web').length, 0, 'web never waited for: stopped at once');
  assert.ok(procs.every((h) => !h.up), 'every started group (web included) was stopped');
  assert.equal(of(log, 'scenario').length, 0);
  assert.equal(VD.readVerdict('o__r', 'FEATURE-001', w.sha), null, 'no verdict is written');
});

test('T4: with app.services, recordGroup and forgetGroup (the lock) are required, like recordRunId', async (t) => {
  for (const k of ['recordGroup', 'forgetGroup']) {
    const w = world(t);
    const { s, log } = seams();
    delete s[k];
    await assert.rejects(VF.verifyFeature(w.args(), s), new RegExp(k));
    assert.equal(of(log, 'provision').length, 0, 'refused before any container');
  }
});

test('T4: the factory wires recordGroup and forgetGroup to the lock for every verification (not only ui sets)', async () => {
  const F = await import(path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'factory.mjs'));
  const calls = [];
  const lock = { recordRunId: (x) => calls.push(['run', x]), recordGroup: (g) => calls.push(['rec', g]), forgetGroup: (g) => calls.push(['fgt', g]) };
  const s = F.verifySeamsFor({ deps: {}, lock });
  s.recordGroup(11); s.forgetGroup(11); s.recordRunId('v-x');
  assert.deepEqual(calls, [['rec', 11], ['fgt', 11], ['run', 'v-x']]);
  assert.equal(F.verifySeamsFor({ deps: {} }).recordGroup, undefined, 'no lock, no seam');
});

// Residual of T4 (review option a): a driver killed between spawning an app process group and recording it leaves that group
// unrecorded. Every sandboxed process of a verification gets TMPDIR inside its run temp, so the run temp is recorded in the lock as
// a marker when it is made, and the next start sweep kills whatever carries it (attribution by environment, no pid reuse risk).
test('T4 residual: each verification run temp is recorded in the lock as a marker before it is returned; a failed record removes it and throws', async () => {
  const F = await import(path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'factory.mjs'));
  const root = tmpDir('t4m-');
  const calls = [];
  let n = 0;
  const make = () => { const d = path.join(root, `rt${n++}`); fs.mkdirSync(d); calls.push(['make', d]); return d; };
  const lock = { recordMarker: (d) => calls.push(['marker', d]) };
  const ctx = { deps: { verifySeams: { makeRunTemp: make } }, lock };
  const d = F.verifySeamsFor(ctx).makeRunTemp();
  assert.deepEqual(calls, [['make', d], ['marker', d]]);
  assert.deepEqual(ctx.runTemps, [d]);
  const bad = { deps: { verifySeams: { makeRunTemp: make } }, lock: { recordMarker: () => { throw new Error('LOCK_LOST'); } } };
  assert.throws(() => F.verifySeamsFor(bad).makeRunTemp(), /run temp .* could not be recorded in the lock/);
  assert.equal(fs.existsSync(path.join(root, 'rt1')), false, 'the unrecorded run temp is removed');
  assert.equal(bad.runTemps, undefined);
  const free = { deps: { verifySeams: { makeRunTemp: make } } };
  assert.ok(F.verifySeamsFor(free).makeRunTemp(), 'no lock (tests, one-off verify): no marker');
  fs.rmSync(root, { recursive: true, force: true });
});

test('T4 residual: after a driver dies, the start sweep kills an unrecorded process whose TMPDIR is inside its recorded run temp and removes the temp', async (t) => {
  const { spawn } = await import('node:child_process');
  const F = await import(path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'factory.mjs'));
  const L = await lib('lock.mjs');
  const fh = fs.realpathSync(tmpDir('t4s-'));
  t.after(() => fs.rmSync(fh, { recursive: true, force: true }));
  const h = L.acquire('o__r', { home: fh, register: () => () => {} });
  const ctx = { fh, key: 'o__r', deps: {}, lock: h };
  const SB = await lib('sandbox.mjs');
  const rt = F.verifySeamsFor({ ...ctx, deps: { verifySeams: { makeRunTemp: () => SB.makeRunTemp(fh) } } }).makeRunTemp();
  // the app process the driver spawned but never recorded as a group: its own session, TMPDIR in the run temp
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { detached: true, stdio: 'ignore', env: { ...process.env, TMPDIR: path.join(rt, 't') } });
  t.after(() => { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } });
  const gone = new Promise((r) => child.on('exit', r));
  // the driver dies: its pid is gone, so the next acquire takes the lock over and inherits the marker
  const doc = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  assert.deepEqual(doc.markers, [rt]);
  fs.writeFileSync(h.file, JSON.stringify({ ...doc, pid: 999999 }));
  const sys = { ...L.SYSTEM, startOf: (pid) => (pid === 999999 ? null : L.SYSTEM.startOf(pid)) };
  const h2 = L.acquire('o__r', { home: fh, sys, register: () => () => {} });
  const ctx2 = { fh, key: 'o__r', deps: {}, lock: h2, git: () => ({ code: 0 }) };
  F.sweep(ctx2);
  await Promise.race([gone, new Promise((_, j) => setTimeout(() => j(new Error('the unrecorded process survived the sweep')), 10000))]);
  assert.equal(ctx2.leftovers, 0);
  assert.equal(fs.existsSync(rt), false, 'the run temp is removed');
  assert.deepEqual(h2.orphanMarkers(), []);
  h2.release();
});

// Final review m-2: the marker sweep kills only by markers under <FACTORY_HOME>/tmp (where every run temp is made). A marker
// elsewhere (a damaged or edited lock) is never scanned or killed by; it stays recorded and counts as a leftover (the run stops).
test('m-2: sweepMarkers scans only markers under FACTORY_HOME/tmp; one elsewhere is a leftover, never a kill scope', async (t) => {
  const F = await import(path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'factory.mjs'));
  const L = await lib('lock.mjs');
  const fh = fs.realpathSync(tmpDir('m2s-'));
  t.after(() => fs.rmSync(fh, { recursive: true, force: true }));
  const inside = path.join(fh, 'tmp', 'aaaaaaaaaaaaaaaaaaaaaaaa'); fs.mkdirSync(inside, { recursive: true });
  const outside = fs.realpathSync(tmpDir('m2o-')); t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const sneaky = path.join(fh, 'tmp', '..', 'work');
  const h = L.acquire('o__r', { home: fh, register: () => () => {} });
  for (const m of [inside, outside, sneaky]) h.recordMarker(m);
  const doc = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  fs.writeFileSync(h.file, JSON.stringify({ ...doc, pid: 999999 }));
  const sys = { ...L.SYSTEM, startOf: (pid) => (pid === 999999 ? null : L.SYSTEM.startOf(pid)) };
  const h2 = L.acquire('o__r', { home: fh, sys, register: () => () => {} });
  const scanned = [];
  const ctx = { fh, key: 'o__r', lock: h2, git: () => ({ code: 0 }), deps: { survivorPids: (list, o) => { scanned.push([...list], [...o.sandbox]); return { ok: true, pids: new Set(), killable: new Set() }; } } };
  F.sweep(ctx);
  assert.ok(scanned.length > 0);
  for (const l of scanned) assert.deepEqual(l, [inside], 'only the marker under FACTORY_HOME/tmp is a kill scope');
  assert.ok(ctx.leftovers >= 1, 'the out-of-scope markers stop the run');
  assert.deepEqual(h2.orphanMarkers().sort(), [outside, sneaky].sort(), 'they stay recorded; the in-scope one is swept and forgotten');
  assert.equal(fs.existsSync(inside), false);
  assert.equal(fs.existsSync(outside), true, 'never removed');
  h2.release();
});

// Final review m-5: a verification with services registers an exit-time removal of its run's labeled containers right after the run
// id is recorded (before any container starts), as readiness does; it is dropped once teardown confirmed nothing is left.
test('m-5: exit-time container cleanup registered after recordRunId, before provision; dropped after a clean teardown; kept when containers remain', async (t) => {
  const w = world(t);
  const { s, log } = seams();
  const spawned = [];
  s.syncSpawn = (bin, args) => { spawned.push([bin, ...args]); return { stdout: args[0] === 'ps' ? 'aaaaaaaaaaaa\n' : '' }; };
  const r = await VF.verifyFeature(w.args(), s);
  assert.equal(r.verdict, 'pass');
  const kinds = log.map((e) => e[0]);
  assert.ok(kinds.indexOf('runId') < kinds.indexOf('exitCleanup') && kinds.indexOf('exitCleanup') < kinds.indexOf('provision'), kinds.join(','));
  assert.ok(kinds.lastIndexOf('rm') < kinds.indexOf('unexit'), 'dropped only after the services are removed');
  const runId = of(log, 'runId')[0][1];
  of(log, 'exitCleanup')[0][1](); // what a SIGINT / exit would run
  assert.deepEqual(spawned[0], ['docker', 'ps', '-aq', '--filter', `label=factory.run=${runId}`]);
  assert.deepEqual(spawned[1], ['docker', 'rm', '-f', '-v', 'aaaaaaaaaaaa']);
  // containers that cannot be removed: the exit cleanup stays registered (the run fails closed)
  const w2 = world(t);
  const b = seams();
  b.docker.cfg.rmFails = { has: () => true, add() {} };
  await assert.rejects(VF.verifyFeature(w2.args(), b.s));
  assert.equal(of(b.log, 'exitCleanup').length, 1);
  assert.equal(of(b.log, 'unexit').length, 0, 'kept: the next exit still tries');
});
