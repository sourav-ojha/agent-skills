// `ui` scenarios in the verifier (Task 9): dispatch (scenarioPlan, verifiable, appPlan with app.ui), two independent evaluator
// sessions per scenario inside the app run phase, the skip rules, api first, steered runs, the fault retry, interruptions, the U29
// time clipping, refusals, the origin and the brief. Flow tests stand in for runUiScenario (fake-sandbox seams, like
// cli-scenarios-verify); the last test runs the real runUiScenario with the fake claude, the real tap and the fake browser server.
// Checkpoint tests are 1b.2 (not in Slice 1).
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

// ---- the flow -----------------------------------------------------------------------------------------------------------------------
test('a ui set passes: two sessions per scenario, each with its own browser run temp (not inside the verification tmp), recorded', async (t) => {
  const w = await uworld(t);
  const temps = [];
  const r = await VF.verifyFeature(w.args(), useams(w, { makeRunTemp: (...a) => { const d = (temps.length, fs.mkdtempSync(path.join(w.fhReal, 'tmp-'))); temps.push(d); return d; } }));
  assert.equal(r.verdict, 'pass', JSON.stringify(r.doc?.results));
  assert.deepEqual(Object.keys(r.doc).sort(), VERDICT_KEYS);
  assert.deepEqual(r.doc.results, [{ id: 'S-1', covers: ['AC-1'], status: 'pass', flaky: false }, { id: 'S-2', covers: ['AC-2', 'EC-1'], status: 'pass', flaky: false }]);
  assert.deepEqual(V.readVerdict('o__r', 'FEATURE-001', w.sha), r.doc);
  assert.deepEqual(r.brief, []); assert.deepEqual(r.families, {});
  assert.equal(r.sessions.length, 4); assert.equal(of(w.log, 'session').length, 4);
  assert.equal(r.steered, 0); assert.equal(r.faults, 0);
  const uis = of(w.log, 'ui');
  assert.deepEqual(uis.map((e) => e[1]), ['S-1', 'S-1', 'S-2', 'S-2']);
  const tmp = temps[0];
  const bruns = uis.map((e) => e[2].brun);
  assert.equal(new Set(bruns).size, 4, 'a fresh browser run temp per session');
  for (const b of bruns) { assert.ok(temps.includes(b), 'made through the makeRunTemp seam'); assert.ok(!b.startsWith(tmp + path.sep), 'not inside the verification tmp'); }
  assert.deepEqual(of(w.log, 'marker').map((e) => e[1]), bruns, 'each recorded in the lock as a marker');
  // the browser run temps are survivor markers of the after-phase checks from their creation on
  const last = of(w.log, 'scan').at(-1)[1];
  for (const b of bruns) assert.ok(last.includes(b));
  assert.equal(of(w.log, 'start').length, 4); assert.equal(of(w.log, 'stop').length, 4);
  // U53 and the session's limits
  const c = uis[0][2];
  assert.equal(c.origin, `http://127.0.0.1:${w.port}`); assert.equal(c.startUrl, `http://127.0.0.1:${w.port}/`);
  assert.equal(uis[2][2].startUrl, `http://127.0.0.1:${w.port}/projects`);
  assert.equal(c.timeoutS, 900); assert.equal(c.maxTurns, 60); assert.equal(c.model, null); assert.equal(c.canary, CANARY);
  assert.equal(c.prefix, S.MCP_TOOL_PREFIX);
  assert.ok(c.evidenceRoot.startsWith(path.join(w.fhReal, 'evidence', 'o__r', 'FEATURE-001', w.sha, 'S-1') + path.sep));
  assert.notEqual(uis[0][2].evidenceRoot, uis[1][2].evidenceRoot);
  assert.notEqual(uis[0][2].token, uis[1][2].token);
  assert.ok(!fs.existsSync(w.wt));
});

test('skip rules: a failed run 1 has no run 2; pass then fail is flaky; families and the brief carry the ui family', async (t) => {
  const w = await uworld(t);
  const r = await VF.verifyFeature(w.args(), useams(w, { runUiScenario: stubUi(w.log, (sc, n) => (sc.id === 'S-1' ? 'fail:content' : n === 1 ? 'pass' : 'fail:action')) }));
  assert.equal(r.verdict, 'fail');
  assert.deepEqual(r.doc.results, [{ id: 'S-1', covers: ['AC-1'], status: 'fail', flaky: false }, { id: 'S-2', covers: ['AC-2', 'EC-1'], status: 'fail', flaky: true }]);
  assert.deepEqual(of(w.log, 'ui').map((e) => e[1]), ['S-1', 'S-2', 'S-2'], 'S-1 run 2 skipped');
  assert.deepEqual(r.families, { 'S-1': 'content', 'S-2': 'action' });
  assert.deepEqual(r.brief, [`AC-1: ${VF.UI_SYMPTOM} (content)`, `AC-2, EC-1: ${VF.UI_SYMPTOM} (action)`]);
  assert.equal(r.sessions.length, 3);
});

test('api+ui: api scenarios run first; an api failure leaves the ui scenarios blocked with no session and out of the brief', async (t) => {
  const w = await uworld(t, { scenarios: doc([ui1, api1]) });
  const r = await VF.verifyFeature(w.args(), useams(w));
  assert.equal(r.verdict, 'pass');
  assert.deepEqual(w.log.filter((e) => e[0] === 'api' || e[0] === 'ui').map((e) => e[0]), ['api', 'api', 'ui', 'ui']);
  assert.deepEqual(r.doc.results.map((x) => x.id), ['S-1', 'S-9'], 'results keep the doc order');
  const w2 = await uworld(t, { scenarios: doc([ui1, api1]) });
  const r2 = await VF.verifyFeature(w2.args(), useams(w2, { runApiScenario: async () => ({ status: 'fail' }) }));
  assert.equal(r2.verdict, 'fail');
  assert.deepEqual(r2.doc.results, [{ id: 'S-1', covers: ['AC-1'], status: 'blocked', flaky: false }, { id: 'S-9', covers: ['AC-9'], status: 'fail', flaky: false }]);
  assert.equal(of(w2.log, 'ui').length, 0); assert.equal(r2.sessions.length, 0);
  assert.deepEqual(r2.brief, ['AC-9: an endpoint returned an unexpected status or body']);
  // a brief recomputed from the stored verdict has the no-family ui line for them (documented)
  assert.deepEqual(VF.symptomBrief(r2.doc.results, doc([ui1, api1]), CANARY), [`AC-1: ${VF.UI_SYMPTOM}`, 'AC-9: an endpoint returned an unexpected status or body']);
});

test('steered: fail with steered counted, not a fault, not retried, and a brief line with no family', async (t) => {
  const w = await uworld(t, { scenarios: doc([ui1]) });
  const r = await VF.verifyFeature(w.args(), useams(w, { runUiScenario: stubUi(w.log, 'steered') }));
  assert.equal(r.verdict, 'fail');
  assert.equal(r.steered, 1); assert.equal(r.faults, 0); assert.equal(r.sessions.length, 1);
  assert.deepEqual(r.families, {});
  assert.deepEqual(r.brief, [`AC-1: ${VF.UI_SYMPTOM}`]);
});

test('faults: each reason is retried once from a fresh app and a pass on the retry counts', async (t) => {
  for (const reason of EV.EVALUATOR_FAULTS) {
    const w = await uworld(t, { scenarios: doc([ui1]) });
    const r = await VF.verifyFeature(w.args(), useams(w, { runUiScenario: stubUi(w.log, [`fault:${reason}`, 'pass']) }));
    assert.equal(r.verdict, 'pass', reason);
    assert.equal(r.faults, 1, reason); assert.equal(r.sessions.length, 3, reason);
    assert.equal(of(w.log, 'start').length, 3, `${reason}: a fresh app start for the retry`);
  }
});

test('faults: two in a row throw EvaluatorFault with no verdict, the app stopped and the worktree removed', async (t) => {
  for (const plan of [['fault:malformed_reply', 'fault:timeout'], ['pass', 'fault:stream_mismatch', 'fault:content_unmatched']]) {
    const w = await uworld(t, { scenarios: doc([ui1]) });
    let app = null;
    const e = await VF.verifyFeature(w.args(), useams(w, { runUiScenario: stubUi(w.log, plan), startSandboxed: () => { w.log.push(['start']); app = { up: true }; return app; } })).then(() => null, (x) => x);
    assert.ok(e instanceof EV.EvaluatorFault, String(e));
    assert.equal(e.faults, 2); assert.equal(e.sessions.length, plan.length);
    assert.equal(V.readVerdict('o__r', 'FEATURE-001', w.sha), null);
    assert.equal(app.up, false); assert.equal(of(w.log, 'start').length, of(w.log, 'stop').length);
    assert.ok(!fs.existsSync(w.wt), 'worktree removed');
  }
});

test('interruptions: a beforeSession stop or budget, a usage limit and a stop throw VerifyInterrupted with no verdict and no retry', async (t) => {
  for (const plan of ['limit', 'stop']) {
    const w = await uworld(t, { scenarios: doc([ui1]) });
    const e = await VF.verifyFeature(w.args(), useams(w, { runUiScenario: stubUi(w.log, plan) })).then(() => null, (x) => x);
    assert.ok(e instanceof EV.VerifyInterrupted, plan); assert.equal(of(w.log, 'ui').length, 1);
    assert.equal(V.readVerdict('o__r', 'FEATURE-001', w.sha), null); assert.ok(!fs.existsSync(w.wt));
  }
  // the real runUiScenario's first step: beforeSession, with no browser run temp and no session
  const w = await uworld(t, { scenarios: doc([ui1]) });
  const made = [];
  const e = await VF.verifyFeature(w.args(), useams(w, {
    runUiScenario: EV.runUiScenario, beforeSession: () => ({ kind: 'budget', scope: 'feature', dim: 'verify_tokens', used: 9, cap: 1 }),
    runSession: () => { throw new Error('no session may start'); },
    makeRunTemp: () => { const d = fs.mkdtempSync(path.join(w.fhReal, 'tmp-')); made.push(d); return d; },
  })).then(() => null, (x) => x);
  assert.ok(e instanceof EV.VerifyInterrupted, String(e)); assert.equal(e.kind, 'budget'); assert.equal(e.dim, 'verify_tokens');
  assert.equal(made.length, 1, 'only the verification tmp');
  assert.equal(V.readVerdict('o__r', 'FEATURE-001', w.sha), null);
});

test('U29: the session timeout is clipped to the time left; with under 60 s left no session starts and verification throws', async (t) => {
  const w = await uworld(t, { scenarios: doc([ui1]) });
  const r = await VF.verifyFeature(w.args({ budgetS: 120 }), useams(w, { now: () => 1000 }));
  assert.equal(r.verdict, 'pass');
  assert.deepEqual(of(w.log, 'ui').map((e) => e[2].timeoutS), [120, 120]);
  const w2 = await uworld(t, { scenarios: doc([ui1]) });
  await assert.rejects(VF.verifyFeature(w2.args({ budgetS: 59 }), useams(w2, { now: () => 1000 })), /time budget/);
  assert.equal(of(w2.log, 'ui').length, 0);
  assert.equal(of(w2.log, 'start').length, of(w2.log, 'stop').length);
  // the default budget of a ui set (U29): 7200 + nUi x 4 x (timeout + 180), and the evaluator config keys are used
  const w3 = await uworld(t, { scenarios: doc([ui1]) });
  const cfg = { ...w3.config, verification: { ...w3.config.verification, session_timeout_s: { ...w3.config.verification.session_timeout_s, evaluator: 600 }, max_turns: { ...w3.config.verification.max_turns, evaluator: 30 }, model: { ...w3.config.verification.model, evaluator: 'sonnet' } } };
  let t0 = 0;
  await VF.verifyFeature(w3.args({ config: cfg }), useams(w3, { now: () => t0 }));
  assert.deepEqual(of(w3.log, 'ui').map((e) => [e[2].timeoutS, e[2].maxTurns, e[2].model]), [[600, 30, 'sonnet'], [600, 30, 'sonnet']]);
  const w4 = await uworld(t, { scenarios: doc([ui1]) });
  let clock = 0;
  await VF.verifyFeature(w4.args(), useams(w4, { now: () => clock, runUiScenario: async (sc, ctx) => { clock += (7200 + 4 * (900 + 180) - 30) * 1000; return stubUi(w4.log, 'pass')(sc, ctx); } })).then(() => null, (x) => x);
  assert.deepEqual(of(w4.log, 'ui').map((e) => e[2].timeoutS), [900], 'run 2 found under 60 s left of the U29 budget');
});

test('an escaped browser process keeps the worktree and throws', async (t) => {
  const w = await uworld(t, { scenarios: doc([ui1]) });
  await assert.rejects(VF.verifyFeature(w.args(), useams(w, { runUiScenario: stubUi(w.log, 'escape') })), /escaped|still running/);
  assert.ok(fs.existsSync(w.wt), 'left in place');
  assert.equal(V.readVerdict('o__r', 'FEATURE-001', w.sha), null);
});

test('the run token never reaches the brief, the verdict or the outcome', async (t) => {
  const w = await uworld(t);
  const r = await VF.verifyFeature(w.args(), useams(w, { runUiScenario: stubUi(w.log, 'fail:content') }));
  const tokens = of(w.log, 'ui').map((e) => e[2].token);
  assert.equal(tokens.length, 2);
  const text = JSON.stringify({ brief: r.brief, doc: r.doc, families: r.families, verdictFile: fs.readFileSync(V.verdictPath('o__r', 'FEATURE-001', w.sha), 'utf8') });
  for (const tok of [...tokens, CANARY]) assert.equal(text.includes(tok), false, tok);
  // a brief line that would contain a run token falls back
  assert.deepEqual(VF.symptomBrief([{ id: 'S-1', covers: ['AC-1'], status: 'fail', failed: 'content' }], doc([ui1]), CANARY, ['a page did not show']), ['behaviour does not satisfy AC-1']);
});

// ---- refusals -----------------------------------------------------------------------------------------------------------------------
test('refusals: a stale browser check or missing lock seams refuse before any worktree; cli+ui and missing app.ui throw', async (t) => {
  const w = await uworld(t);
  await assert.rejects(VF.verifyFeature(w.args(), useams(w, { browserStatus: () => ({ ok: false, why: 'needs browser' }) })), /needs browser/);
  await assert.rejects(VF.verifyFeature(w.args(), useams(w, { recordGroup: undefined })), /recordGroup/);
  await assert.rejects(VF.verifyFeature(w.args(), useams(w, { serverArgv: undefined, browserTools: () => ({ ok: false, why: 'x' }) })), /needs browser/);
  await assert.rejects(VF.verifyFeature(w.args({ scenarios: doc([ui1, cli1]) }), useams(w)), /mixes/);
  await assert.rejects(VF.verifyFeature(w.args({ config: { ...w.config, app: { ...w.config.app, ui: null } } }), useams(w)), /app\.ui is required/);
  const many = doc(Array.from({ length: 11 }, (_, i) => ({ ...ui1, id: `S-${i + 1}` })));
  await assert.rejects(VF.verifyFeature(w.args({ scenarios: many }), useams(w)), /more than 10 ui scenarios/);
  await assert.rejects(VF.verifyFeature(w.args({ scenarios: doc([{ ...ui1, steps: [] }]) }), useams(w)), /invalid ui scenario/);
  assert.equal(of(w.log, 'git').length, 0, 'no worktree was made');
  assert.equal(of(w.log, 'ui').length, 0);
});

test('verifiable: the U26 reasons', async (t) => {
  const w = await uworld(t);
  const okB = { browser: { ok: true } };
  assert.deepEqual(VF.verifiable(doc(), w.config, okB), { ok: true });
  assert.deepEqual(VF.verifiable(doc([ui1, api1]), w.config, okB), { ok: true });
  assert.deepEqual(VF.verifiable(doc(), w.config), { ok: false, why: 'needs browser' });
  assert.deepEqual(VF.verifiable(doc(), w.config, { browser: { ok: false, why: 'needs browser' } }), { ok: false, why: 'needs browser' });
  assert.deepEqual(VF.verifiable(doc(), { app: { ...w.config.app, ui: null } }, okB), { ok: false, why: 'needs app.ui' });
  assert.deepEqual(VF.verifiable(doc(), { app: { ...w.config.app, start: null } }, okB), { ok: false, why: 'needs app.start' });
  assert.deepEqual(VF.verifiable(doc([ui1, api1]), { app: { ...w.config.app, ui: null } }, okB), { ok: false, why: 'needs app.ui' });
  assert.deepEqual(VF.verifiable(doc([ui1, cli1]), w.config, okB), { ok: false, why: 'mixed kinds' });
  assert.deepEqual(VF.verifiable(doc([api1, cli1]), w.config, okB), { ok: false, why: 'mixed kinds' });
  assert.deepEqual(VF.verifiable(doc([]), w.config, okB), { ok: false, why: 'no scenarios' });
  assert.deepEqual(VF.verifiable(doc([api1]), w.config), { ok: true }, 'an api set needs no browser');
  assert.deepEqual(VF.scenarioPlan(doc([ui1, api1]), VCH).kind, 'api+ui');
  assert.deepEqual(VF.scenarioPlan(doc(), VCH).kind, 'ui');
  assert.throws(() => VF.scenarioPlan(doc([ui1, cli1]), VCH), /mixes/);
});

test('symptomBrief: ui lines carry IDs, the fixed sentence and a family word only; no setup, steps, expect, start, quote or canary', () => {
  const sc = doc([
    { ...ui1 },
    { ...ui2 },
    { id: 'S-3', covers: ['AC-3'], kind: 'ui', start: '/settings/profile', steps: ['Click save'], expect: [{ absent: 'An error banner' }] },
  ]);
  const lines = VF.symptomBrief([
    { id: 'S-1', covers: ['AC-1'], status: 'fail', failed: 'content' },
    { id: 'S-2', covers: ['AC-2', 'EC-1'], status: 'fail', failed: 'not-a-family' },
    { id: 'S-3', covers: ['AC-3'], status: 'blocked', failed: 'navigate' },
  ], sc, CANARY);
  assert.deepEqual(lines, [`AC-1: ${VF.UI_SYMPTOM} (content)`, `AC-2, EC-1: ${VF.UI_SYMPTOM}`, `AC-3: ${VF.UI_SYMPTOM} (navigate)`]);
  const all = lines.join('\n');
  for (const f of ['/settings/profile', 'Click save', 'An error banner', CANARY, 'Create a project', '/projects']) assert.equal(all.includes(f), false, f);
  assert.ok(VF.scenarioStrings(sc.scenarios, CANARY).has('/settings/profile'), 'start is a forbidden string (U24)');
  // a scenario string inside the sentence makes the line fall back to the IDs-only form
  assert.deepEqual(VF.symptomBrief([{ id: 'S-1', covers: ['AC-1'], status: 'fail', failed: 'content' }], doc([{ ...ui1, steps: ['did not show'] }]), CANARY), ['behaviour does not satisfy AC-1']);
});

// ---- integration: the real runUiScenario -----------------------------------------------------------------------------------------
test('integration: real runUiScenario, fake claude, real tap and fake browser server; a fault then two honest passes', async (t) => {
  const w = await uworld(t, { scenarios: doc([ui1]) });
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ui-verify-fake-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  fs.symlinkSync(path.join(FAKE, 'claude'), path.join(d, 'claude'));
  const flog = path.join(d, 'log.jsonl');
  fs.writeFileSync(path.join(d, 'fake.json'), JSON.stringify({ log: flog, evaluator: ['malformed', 'honest-pass'] }));
  let srv = null;
  const html = '<html><title>t</title><h1>Hello World</h1><button>Add</button></html>';
  const groups = [];
  const r = await VF.verifyFeature(w.args(), useams(w, {
    runUiScenario: EV.runUiScenario,
    runSession: (o) => S.runSession({ ...o, claudeBin: path.join(d, 'claude'), killGraceMs: 300 }),
    serverArgv: ({ brun }) => ['/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', `HOME=${brun}/home`, `TMPDIR=${brun}`, process.execPath, FAKE_SERVER, '--output-dir', `${brun}/evidence`],
    recordGroup: (g) => groups.push(g),
    teardownGraceMs: 2000,
    startSandboxed: () => {
      const app = { up: true };
      srv = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(html); });
      app.listening = new Promise((res) => srv.listen(w.port, '127.0.0.1', res));
      w.log.push(['start']);
      return app;
    },
    waitReady: async (_, app) => { await app.listening; return true; },
    stopApp: async (app) => { w.log.push(['stop']); await new Promise((res) => { srv.closeAllConnections?.(); srv.close(res); }); app.up = false; },
  }));
  assert.equal(r.verdict, 'pass', JSON.stringify({ results: r.doc?.results }));
  assert.equal(r.faults, 1); assert.equal(r.sessions.length, 3); assert.equal(groups.length, 3);
  const prompts = fs.readFileSync(flog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).stdinPrompt);
  assert.equal(prompts.length, 3);
  for (const p of prompts) assert.equal(p.includes(CANARY), false);
  // three evidence dirs under FACTORY_HOME/evidence, one per session; no browser run temp left
  const ev = path.join(w.fhReal, 'evidence', 'o__r', 'FEATURE-001', w.sha, 'S-1');
  assert.deepEqual(fs.readdirSync(ev).sort(), ['r1', 'r2', 'r3']);
  assert.deepEqual(fs.readdirSync(w.tmpRoot), [], 'every run temp removed');
  assert.ok(!fs.existsSync(w.wt));
});
