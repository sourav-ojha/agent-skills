// Per-scenario evaluator turn cap (Phase 4 task 7): uiTurnCap's formula and its defensive input handling, the cap each ui session gets
// through verifyFeature, a cap hit (max_turns) holding the feature and never passing, own criteria always running, and U22.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, tmpDir } from './helpers.mjs';

const lib = (f) => import(path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib', f));
const VF = await lib('verify.mjs');
const V = await lib('verdict.mjs');
const EV = await lib('evaluator.mjs');
const GS = await lib('gitsafe.mjs');
const CFG = await lib('config.mjs');
const S = await lib('sessions.mjs');
const TAP = await lib('tap.mjs');
const CP = await lib('checkpoint.mjs');
const { startStatefulApp } = await import(path.join(REPO, 'tests', 'fixtures', 'fake-ui-app.mjs'));

const ISO_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ui-verify-home-')));
process.env.HOME = ISO_HOME;
process.on('exit', () => fs.rmSync(ISO_HOME, { recursive: true, force: true }));

const CANARY = 'fx-c1c1c1';
const VCH = `sha256:${'4'.repeat(64)}`;
const VERDICT_KEYS = ['at', 'criteria_hash', 'feature', 'results', 'scenarios_hash', 'sha', 'verdict'];
const FAKE = path.join(REPO, 'tests', 'fixtures', 'fake-claude');
const FAKE_SERVER = path.join(REPO, 'tests', 'fixtures', 'fake-browser-mcp', 'server.mjs');

const ui1 = { id: 'S-1', covers: ['AC-1'], kind: 'ui', steps: ['Open the list page'], expect: ['A heading names the list'] };
const ui2 = { id: 'S-2', covers: ['AC-2', 'EC-1'], kind: 'ui', start: '/projects', setup: [`Create a project named ${CANARY}`], steps: ['Open the projects page'], expect: [`A project named ${CANARY} is listed`] };
const api1 = { id: 'S-9', covers: ['AC-9'], kind: 'api', request: { method: 'GET', path: '/api/items' }, assert: [{ status: 200 }] };
const cli1 = { id: 'S-7', covers: ['AC-7'], kind: 'cli', run: { args: ['about'] }, assert: [{ exit: 0 }] };
const doc = (scenarios = [ui1, ui2]) => ({ feature: 'FEATURE-001', criteria_hash: VCH, canary: CANARY, scenarios });

const rawGit = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8', env: GS.gitEnv() });
async function freePort() { const s = http.createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; }

// FACTORY_HOME + a factory clone with a base commit and one feature commit. The config's base_url uses `localhost` (U53 pins it).
async function uworld(t, { app = {}, scenarios } = {}) {
  const root = fs.realpathSync(tmpDir('ui-verify-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fh = path.join(root, 'fh'); fs.mkdirSync(fh);
  const prev = process.env.FACTORY_HOME; process.env.FACTORY_HOME = fh;
  t.after(() => { if (prev === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = prev; });
  const clone = path.join(root, 'clone'); fs.mkdirSync(clone);
  const g = (...a) => { const r = rawGit(clone, ...a); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@x'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(clone, 'server.mjs'), 'console.log(1)\n');
  g('add', '-A'); g('commit', '-q', '-m', 'base'); g('update-ref', 'refs/remotes/origin/main', 'HEAD');
  fs.writeFileSync(path.join(clone, 'feature.txt'), 'x\n');
  g('add', '-A'); g('commit', '-q', '-m', 'feature'); const sha = g('rev-parse', 'HEAD');
  g('checkout', '-q', 'main');
  const port = await freePort();
  const { config, errors } = CFG.parseConfig({ base: 'main', app: { start: ['node', 'server.mjs'], base_url: `http://localhost:${port}`, ready: { url: `http://localhost:${port}/health` }, ui: { entry: '/' }, ...app } });
  assert.deepEqual(errors, []);
  const log = [];
  const git = (...a) => { if (a[0] === 'worktree') log.push(['git', a[1]]); return GS.gitSafeOpts(clone, a); };
  const fhReal = fs.realpathSync(fh);
  const wt = path.join(fhReal, 'work', 'o__r', `FEATURE-001-${sha}`);
  const args = (over = {}) => ({ repoKey: 'o__r', id: 'FEATURE-001', sha, baseRef: 'refs/remotes/origin/main', config, scenarios: scenarios ?? doc(), criteriaHash: VCH, git, ...over });
  return { root, fh, fhReal, sha, config, log, git, wt, port, args, tmpRoot: path.join(fhReal, 'tmp') };
}

const SESSION = Object.freeze({ role: 'evaluator', id: null, in: 100, out: 10, cache_create: 5, cache_read: 50, turns: 4, cost_usd: null });
// A stand-in runUiScenario. `plan(sc, n)` gives the n-th call's outcome: 'pass', 'fail:<family>', 'blocked:<family>', 'steered',
// 'fault:<reason>', 'limit', 'stop', 'escape'. It makes its browser run temp and draws its run token through ctx.seams, as the real one.
function stubUi(log, plan) {
  let n = 0;
  return async (sc, ctx) => {
    const p = typeof plan === 'function' ? plan(sc, n) : Array.isArray(plan) ? plan[Math.min(n, plan.length - 1)] : (plan ?? 'pass');
    n++;
    const brun = ctx.seams.makeRunTemp();
    ctx.seams.recordMarker(brun);
    const token = ctx.seams.newRunToken();
    const { seams, ...rest } = ctx;
    log.push(['ui', sc.id, { ...rest, brun, token }]);
    ctx.seams.onSession({ ...SESSION });
    if (p === 'escape') { const e = new Error('a browser process escaped'); e.escaped = true; throw e; }
    ctx.seams.removeRunTemp(brun);
    if (p === 'pass') return { status: 'pass', session: SESSION };
    if (p === 'steered') return { status: 'fail', steered: true, session: SESSION };
    if (p === 'limit') throw new EV.VerifyInterrupted({ kind: 'limit', limit: 'session', resetAt: null });
    if (p === 'stop') throw new EV.VerifyInterrupted({ kind: 'stop' });
    const [k, w] = p.split(':');
    if (k === 'fault') throw new EV.EvaluatorFault(w);
    return { status: k, family: w, session: SESSION };
  };
}
function useams(w, over = {}) {
  const { log } = w;
  return {
    sandboxAvailable: () => ({ ok: true }),
    sandboxProfile: (o) => `(version 1)\n; net ${JSON.stringify(o.network)}\n`,
    runSandboxed: async (argv) => { log.push(['setup', argv]); return { code: 0, timedOut: false }; },
    startSandboxed: () => { log.push(['start']); return { pid: 0, pgid: 0, up: true }; },
    stopApp: async (app) => { log.push(['stop']); app.up = false; },
    alive: (app) => Boolean(app?.up), waitReady: async () => true,
    portInUse: async () => false,
    survivors: async (m) => { log.push(['scan', m]); return 0; },
    runApiScenario: async (sc) => { log.push(['api', sc.id]); return { status: 'pass' }; },
    browserStatus: () => ({ ok: true }),
    recordGroup: (g) => log.push(['group', g]), recordMarker: (m) => log.push(['marker', m]),
    serverArgv: () => ['/bin/echo'], profileText: () => '(version 1)\n',
    onSession: (e) => log.push(['session', e]),
    runUiScenario: stubUi(log, 'pass'),
    ...over,
  };
}
const of = (log, k) => log.filter((e) => e[0] === k);

const sc = (setup, steps, expect) => ({ setup: Array(setup).fill('s'), steps: Array(steps).fill('t'), expect: Array(expect).fill('e') });

test('uiTurnCap: 12 + 4 x (setup + steps) + 2 x expect, capped by maxTurns', () => {
  assert.equal(EV.uiTurnCap(sc(0, 1, 1), 60), 18);
  assert.equal(EV.uiTurnCap({ steps: ['a'], expect: ['b'] }, 60), 18, 'setup is optional');
  assert.equal(EV.uiTurnCap(sc(20, 20, 10), 60), 60);
  assert.equal(EV.uiTurnCap(sc(20, 20, 10), 1000), 12 + 160 + 20);
  assert.equal(EV.uiTurnCap(sc(0, 1, 1), 10), 10, 'never above maxTurns');
});

test('uiTurnCap: never below 5, never above maxTurns when maxTurns >= 5, and the floor for a smaller maxTurns', () => {
  assert.equal(EV.uiTurnCap(sc(0, 0, 0), 60), 12);
  assert.equal(EV.uiTurnCap(sc(0, 1, 1), 5), 5);
  assert.equal(EV.uiTurnCap(sc(0, 1, 1), 6), 6);
  for (const m of [4, 1, 0, -3]) assert.equal(EV.uiTurnCap(sc(0, 1, 1), m), 5, `maxTurns ${m}: the verifyFeature floor of 5`);
});

test('uiTurnCap: defensive input never gives NaN, Infinity or a negative number', () => {
  const ok = (v) => Number.isInteger(v) && v >= 5;
  for (const bad of [undefined, null, 'x', 7, {}, true]) {
    for (const k of ['setup', 'steps', 'expect']) {
      const s = { setup: ['a'], steps: ['a'], expect: ['a'], [k]: bad };
      const v = EV.uiTurnCap(s, 60); assert.ok(ok(v) && v <= 60, `${k}=${String(bad)} -> ${v}`);
    }
  }
  for (const s of [undefined, null, {}, 'x', 5, []]) { const v = EV.uiTurnCap(s, 60); assert.ok(ok(v) && v <= 60, String(s)); assert.equal(v, 12); }
  for (const m of [NaN, undefined, null, 'x', -Infinity, -1, 0]) assert.equal(EV.uiTurnCap(sc(0, 1, 1), m), 5, `maxTurns ${String(m)}`);
  assert.equal(EV.uiTurnCap(sc(0, 1, 1), 40.7), 18);
  assert.equal(EV.uiTurnCap(sc(0, 20, 20), 40.7), 40, 'a fractional maxTurns is floored, not exceeded');
  assert.equal(EV.uiTurnCap(sc(0, 1, 1), Infinity), 18);
  const huge = { steps: new Array(1e6).fill('s'), expect: new Array(1e6).fill('e') };
  assert.equal(EV.uiTurnCap(huge, 60), 60);
  assert.equal(EV.uiTurnCap(huge, 1000), 1000);
});

test('verifyFeature: each ui session gets the cap of its own scenario', async (t) => {
  const big = { id: 'S-3', covers: ['AC-3'], kind: 'ui', setup: ['a', 'b', 'c'], steps: ['1', '2', '3', '4'], expect: ['x', 'y', 'z'] };
  const w = await uworld(t, { scenarios: doc([ui1, ui2, big]) });
  const r = await VF.verifyFeature(w.args(), useams(w));
  assert.equal(r.verdict, 'pass');
  const got = of(w.log, 'ui').map((e) => [e[1], e[2].maxTurns]);
  assert.deepEqual(got, [['S-1', 18], ['S-1', 18], ['S-2', 22], ['S-2', 22], ['S-3', 12 + 28 + 6], ['S-3', 12 + 28 + 6]]);
});

test('verifyFeature: the configured evaluator max turns is the ceiling', async (t) => {
  const w = await uworld(t, { scenarios: doc([ui1, ui2]) });
  await VF.verifyFeature(w.args({ evaluator: { maxTurns: 20 } }), useams(w));
  assert.deepEqual(of(w.log, 'ui').map((e) => e[2].maxTurns), [18, 18, 20, 20]);
  const w2 = await uworld(t, { scenarios: doc([ui1]) });
  await VF.verifyFeature(w2.args({ evaluator: { maxTurns: 5 } }), useams(w2));
  assert.deepEqual(of(w2.log, 'ui').map((e) => e[2].maxTurns), [5, 5]);
});

test('a session that hits max_turns twice holds the feature (EvaluatorFault, no verdict), never a pass', async (t) => {
  const w = await uworld(t, { scenarios: doc([ui1]) });
  const e = await VF.verifyFeature(w.args(), useams(w, { runUiScenario: stubUi(w.log, 'fault:max_turns') })).then(() => null, (x) => x);
  assert.ok(e instanceof EV.EvaluatorFault, String(e));
  assert.equal(e.reason, 'max_turns'); assert.equal(e.faults, 2);
  assert.equal(V.readVerdict('o__r', 'FEATURE-001', w.sha), null);
  assert.equal(of(w.log, 'ui').length, 2);
  // once is retried, and a pass on the retry is the verdict (the retry is a fresh session)
  const w2 = await uworld(t, { scenarios: doc([ui1]) });
  const r = await VF.verifyFeature(w2.args(), useams(w2, { runUiScenario: stubUi(w2.log, ['fault:max_turns', 'pass', 'pass']) }));
  assert.equal(r.verdict, 'pass'); assert.equal(r.faults, 1);
});

test('own criteria always run: 3 api and 4 ui scenarios all run, whatever the diff touches', async (t) => {
  const apis = [1, 2, 3].map((i) => ({ ...api1, id: `S-${20 + i}`, covers: [`AC-${20 + i}`] }));
  const uis = [1, 2, 3, 4].map((i) => ({ ...ui1, id: `S-${30 + i}`, covers: [`AC-${30 + i}`] }));
  const w = await uworld(t, { scenarios: doc([...apis, ...uis]) });
  const r = await VF.verifyFeature(w.args(), useams(w));
  assert.equal(r.verdict, 'pass', JSON.stringify(r.doc?.results));
  assert.deepEqual(of(w.log, 'api').map((e) => e[1]), apis.flatMap((a) => [a.id, a.id]));
  assert.deepEqual(of(w.log, 'ui').map((e) => e[1]), uis.flatMap((u) => [u.id, u.id]));
});

test('U22 unchanged: a ui run whose first session fails does not start its second', async (t) => {
  const w = await uworld(t, { scenarios: doc([ui1]) });
  const r = await VF.verifyFeature(w.args(), useams(w, { runUiScenario: stubUi(w.log, 'fail:content') }));
  assert.equal(r.verdict, 'fail');
  assert.equal(of(w.log, 'ui').length, 1);
});
