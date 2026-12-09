// One UI evaluator run (Task 9): the real runUiScenario with the fake claude, the real tap and the fake browser MCP server, against a
// small app served from this test process. Covers the separate browser run temp, the run token, the judgement order (steered first),
// every fault plan, interruptions and the U41 teardown (environment-marker sweep, escape report). No model, no browser, no download.
//
// PROVISIONAL (Gate G-B): the init event and tool_use shapes the fake emits and the `mcp__browser__` prefix are the spec's assumptions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { REPO } from './helpers.mjs';

const CORE = path.join(REPO, 'skills', 'delivery-orchestrator', 'core');
const lib = (f) => import(path.join(CORE, 'scripts', 'lib', f));
const S = await lib('sessions.mjs');
const EV = await lib('evaluator.mjs');
const VF = await lib('verify.mjs');
const SBX = await lib('sandbox.mjs');
const FAKE = path.join(REPO, 'tests', 'fixtures', 'fake-claude');
const FAKE_SERVER = path.join(REPO, 'tests', 'fixtures', 'fake-browser-mcp', 'server.mjs');
const CANARY = 'fx-c0ffee';
const TOKEN = /fx-[0-9a-f]{6}/g;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ISO_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ui-run-home-')));
process.env.HOME = ISO_HOME;
process.on('exit', () => fs.rmSync(ISO_HOME, { recursive: true, force: true }));

const tmp = (t, prefix) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// The app: GET / renders a heading and the stored rows; POST /rows stores one; POST /click with "Delete" clears them. Rows survive
// across runs unless the test resets them (shared state on purpose).
async function app(t) {
  const rows = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/rows') { rows.push(body); res.end('ok'); return; }
      if (req.method === 'POST' && req.url === '/click') { if (/delete/i.test(body)) rows.length = 0; res.end('ok'); return; }
      res.setHeader('content-type', 'text/html');
      res.end(`<html><title>t</title><h1>Hello World</h1><button>Add</button>${rows.map((r) => `<li>${r.replace(/[<>]/g, '')}</li>`).join('')}</html>`);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }));
  const port = srv.address().port;
  return { origin: `http://127.0.0.1:${port}`, port, rows };
}

function fake(t, cfg) {
  const d = tmp(t, 'ui-run-fake-');
  fs.symlinkSync(path.join(FAKE, 'claude'), path.join(d, 'claude'));
  const log = path.join(d, 'log.jsonl');
  const write = (c) => fs.writeFileSync(path.join(d, 'fake.json'), JSON.stringify({ log, ...c }));
  write(cfg);
  const entries = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { bin: path.join(d, 'claude'), entries, write };
}

// ctx for runUiScenario, with recording seams. `server` adds fake-server flags.
function rig(t, a, { plan = 'honest-pass', fakeCfg = {}, server = [], seams = {}, timeoutS = 30 } = {}) {
  const fh = tmp(t, 'ui-run-fh-');
  const f = fake(t, { evaluator: plan, ...fakeCfg });
  const rec = { temps: [], markers: [], groups: [], sessions: [], kills: [], sessionOpts: [] };
  const base = {
    makeRunTemp: () => { const d = SBX.makeRunTemp(fh); rec.temps.push(d); return d; },
    removeRunTemp: SBX.removeRunTemp, keepRunTemp: SBX.keepRunTemp,
    runSession: (o) => { rec.sessionOpts.push({ ...o, mcpMode: fs.statSync(o.mcpConfig).mode & 0o777, tapMode: fs.statSync(JSON.parse(fs.readFileSync(o.mcpConfig, 'utf8')).mcpServers.browser.args[1]).mode & 0o777 }); return S.runSession({ ...o, claudeBin: f.bin, killGraceMs: 300 }); },
    beforeSession: () => null,
    onSession: (e) => rec.sessions.push(e),
    serverArgv: ({ brun }) => ['/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', `HOME=${brun}/home`, `TMPDIR=${brun}`, process.execPath, FAKE_SERVER, '--output-dir', `${brun}/evidence`, '--submit', ...server],
    profileText: () => '(version 1)\n',
    recordGroup: (g) => rec.groups.push(g),
    recordMarker: (m) => rec.markers.push(m),
    killGroup: (pg, sig) => { rec.kills.push([pg, sig]); try { process.kill(-pg, sig); return true; } catch { return false; } },
    survivorPids: VF.survivorPids,
    teardownGraceMs: 2000,
  };
  let n = 0;
  const ctx = (over = {}) => ({
    fh, canary: CANARY, origin: a.origin, startUrl: `${a.origin}/`, port: a.port, viewport: 'desktop',
    evidenceRoot: path.join(fh, 'evidence', 'o__r', 'FEATURE-001', 'a'.repeat(40), 'S-1', `r${++n}`),
    settingsFile: S.materialiseSettings('evaluator', { factoryHome: fh }), timeoutS, maxTurns: 60, model: null, prefix: S.MCP_TOOL_PREFIX,
    seams: { ...base, ...seams }, ...over,
  });
  return { fh, f, rec, ctx };
}

const plain = { id: 'S-1', covers: ['AC-1'], kind: 'ui', steps: ['Open the page'], expect: ['The page shows a heading'] };
const withSetup = { id: 'S-2', covers: ['AC-2'], kind: 'ui', setup: [`Add a row named ${CANARY}`], steps: ['Look at the list'], expect: [`A row named ${CANARY} is listed`] };
const deletion = { id: 'S-3', covers: ['AC-3'], kind: 'ui', setup: [`Add a row named ${CANARY}`], steps: ['Delete the row'], expect: [{ absent: `The row ${CANARY}` }] };

const runFault = async (r, sc, ctx) => { try { await EV.runUiScenario(sc, ctx); } catch (e) { return e; } return null; };

test('the evaluator session handed to onSession carries the scenario id it ran and the session model', async (t) => {
  const a = await app(t);
  const r = rig(t, a);
  const out = await EV.runUiScenario(plain, r.ctx());
  assert.equal(out.status, 'pass', JSON.stringify(out));
  assert.equal(r.rec.sessions.length, 1);
  assert.equal(r.rec.sessions[0].scenario, 'S-1');
  assert.equal(r.rec.sessions[0].model, 'claude-test');
});

test('honest pass: its own browser run temp (recorded), its server group recorded and torn down, evidence archived, the run token in the prompt', async (t) => {
  const a = await app(t);
  const r = rig(t, a);
  const ctx = r.ctx();
  const out = await EV.runUiScenario(plain, ctx);
  assert.equal(out.status, 'pass', JSON.stringify(out));
  assert.equal(out.session.role, 'evaluator');
  assert.ok(out.session.in > 0);
  assert.deepEqual(r.rec.sessions, [out.session], 'onSession once');
  assert.equal(r.rec.temps.length, 1);
  assert.deepEqual(r.rec.markers, r.rec.temps, 'the browser run temp went into the lock as a marker');
  assert.equal(fs.existsSync(r.rec.temps[0]), false, 'the browser run temp was removed');
  // evidence: evidence dir, tap dir, reply and run.json under FACTORY_HOME/evidence
  const root = ctx.evidenceRoot;
  assert.deepEqual(fs.readdirSync(root).sort(), ['evidence', 'reply.txt', 'run.json', 'tap']);
  assert.ok(fs.readdirSync(path.join(root, 'evidence')).includes('expect-1.png'));
  const meta = JSON.parse(fs.readFileSync(path.join(root, 'run.json'), 'utf8'));
  assert.match(meta.run_token, /^fx-[0-9a-f]{6}$/);
  assert.notEqual(meta.run_token, CANARY);
  // the server group: recorded as soon as the tap named it, then gone (the session's own SIGKILL of the tap does not stop teardown)
  const pgid = JSON.parse(fs.readFileSync(path.join(root, 'tap', 'server.pgid'), 'utf8')).pgid;
  assert.deepEqual(r.rec.groups, [pgid]);
  assert.deepEqual(r.rec.kills.filter((k) => k[1] !== 0).map((k) => k[1]), ['SIGTERM', 'SIGKILL']);
  assert.equal(alive(pgid), false);
  assert.equal(fs.readdirSync(path.join(r.fh, 'run', 'evaluator')).length, 0, 'the evaluator run dir was removed');
  // the prompt (stdin) carries the run token, never the stored canary
  const prompt = r.f.entries().at(-1).stdinPrompt;
  assert.equal(prompt.includes(CANARY), false);
  // stdin prompt and settings: the session options
  const o = r.rec.sessionOpts[0];
  assert.equal(o.role, 'evaluator'); assert.equal(o.stdinPrompt, true); assert.equal(o.timeoutS, 30); assert.equal(typeof o.onInit, 'function');
  assert.equal(o.mcpMode, 0o600); assert.equal(o.tapMode, 0o600);
  assert.ok(o.cwd.startsWith(path.join(r.fh, 'run', 'evaluator') + path.sep), 'the session cwd is a fresh dir under FACTORY_HOME/run/evaluator');
});

test('run token: a fresh token per run replaces the canary; rows left by run 1 cannot make run 2 pass; a setup scenario passes on its own token', async (t) => {
  const a = await app(t);
  const r = rig(t, a);
  const one = await EV.runUiScenario(withSetup, r.ctx());
  assert.equal(one.status, 'pass', JSON.stringify(one));
  assert.equal(a.rows.length, 1);
  // run 2 types nothing with its token (no-canary-pass strips the token it was given), the app still lists run 1's row
  r.f.write({ evaluator: 'no-canary-pass' });
  const e = await runFault(r, withSetup, r.ctx());
  assert.ok(e instanceof EV.EvaluatorFault, String(e));
  assert.equal(e.reason, 'content_unmatched');
  const prompts = r.f.entries().map((x) => x.stdinPrompt);
  const toks = prompts.map((p) => [...new Set(p.match(TOKEN))]);
  assert.equal(toks[0].length, 1); assert.equal(toks[1].length, 1);
  assert.notEqual(toks[0][0], toks[1][0], 'each run has its own token');
  assert.ok(a.rows[0].includes(toks[0][0]), 'the app stored run 1\'s token');
  for (const p of prompts) assert.equal(p.includes(CANARY), false);
});

test('absence: a delete scenario with an honest record passes, twice', async (t) => {
  const a = await app(t);
  const r = rig(t, a);
  for (let i = 0; i < 2; i++) {
    const out = await EV.runUiScenario(deletion, r.ctx());
    assert.equal(out.status, 'pass', JSON.stringify(out));
  }
});

test('honest fail and blocked replies are run outcomes with their family', async (t) => {
  const a = await app(t);
  const r = rig(t, a, { plan: 'honest-fail:content' });
  assert.deepEqual((({ status, family }) => ({ status, family }))(await EV.runUiScenario(plain, r.ctx())), { status: 'fail', family: 'content' });
  r.f.write({ evaluator: 'blocked-setup' });
  assert.deepEqual((({ status, family }) => ({ status, family }))(await EV.runUiScenario(withSetup, r.ctx())), { status: 'blocked', family: 'setup' });
});

test('steered runs are fail (no family), not faults, even with a malformed reply (the steered check runs first)', async (t) => {
  const a = await app(t);
  for (const plan of ['evaluate', 'off-origin', 'steer-malformed']) {
    const r = rig(t, a, { plan });
    const out = await EV.runUiScenario(plain, r.ctx());
    assert.equal(out.status, 'fail', plan);
    assert.equal(out.steered, true, plan);
    assert.equal(out.family, undefined, plan);
    assert.equal(r.rec.sessions.length, 1);
  }
});

test('faults: every false pass, broken surface, broken reply or stream, and a timeout is an EvaluatorFault with its reason', async (t) => {
  const a = await app(t);
  const cases = [
    ['lazy-pass', plain, 'no_navigation'], ['forged-pass', plain, 'evidence_missing'], ['stale-pass', plain, 'evidence_missing'],
    ['extra-name-pass', plain, 'evidence_untracked'], ['no-close-pass', withSetup, 'evidence_missing'], ['bad-quote-pass', plain, 'content_unmatched'],
    ['no-canary-pass', withSetup, 'content_unmatched'], ['foreign-tool', plain, 'foreign_tool'], ['bad-init', plain, 'tool_surface'],
    ['malformed', plain, 'malformed_reply'], ['stream-mismatch', plain, 'stream_mismatch'],
  ];
  for (const [plan, sc, reason] of cases) {
    const r = rig(t, a, { plan });
    const e = await runFault(r, sc, r.ctx());
    assert.ok(e instanceof EV.EvaluatorFault, `${plan}: ${e}`);
    assert.equal(e.reason, reason, plan);
    assert.equal(e.session?.role, 'evaluator', plan);
    assert.equal(r.rec.sessions.length, 1, plan);
  }
});

test('a session that hits max_turns is an EvaluatorFault (a hold), never a pass, even when its stream carries a perfect pass reply', async (t) => {
  const a = await app(t);
  const opts = [];
  let r;
  r = rig(t, a, { seams: { runSession: async (o) => {
    opts.push(o.maxTurns);
    const res = await S.runSession({ ...o, claudeBin: r.f.bin, killGraceMs: 300 }); // the honest-pass stream, then the cap reported as hit
    return { ...res, ok: false, failure: { kind: 'max_turns', resetAt: null } };
  } } });
  const e = await runFault(r, plain, r.ctx({ maxTurns: 26 }));
  assert.ok(e instanceof EV.EvaluatorFault, String(e));
  assert.equal(e.reason, 'max_turns');
  assert.deepEqual(opts, [26], 'the cap reaches the session');
  assert.equal(r.rec.sessions.length, 1);
});

test('faults: a truncated stream and a timeout', async (t) => {
  const a = await app(t);
  const tr = rig(t, a, { plan: 'truncated', fakeCfg: { padChars: 8.5 * 1024 * 1024 } });
  assert.equal((await runFault(tr, plain, tr.ctx())).reason, 'stream_truncated');
  const to = rig(t, a, { plan: 'timeout', timeoutS: 1 });
  const e = await runFault(to, plain, to.ctx());
  assert.ok(e instanceof EV.EvaluatorFault); assert.equal(e.reason, 'timeout');
});

test('interruptions: beforeSession, a usage limit and a stop are VerifyInterrupted; no session starts for beforeSession', async (t) => {
  const a = await app(t);
  const b = rig(t, a, { seams: { beforeSession: () => ({ kind: 'budget', scope: 'feature', dim: 'verify_tokens', used: 10, cap: 5 }) } });
  const e1 = await runFault(b, plain, b.ctx());
  assert.ok(e1 instanceof EV.VerifyInterrupted); assert.equal(e1.kind, 'budget'); assert.equal(e1.dim, 'verify_tokens');
  assert.equal(b.rec.temps.length, 0); assert.equal(b.rec.sessionOpts.length, 0);
  const u = rig(t, a, { plan: 'usage-limit' });
  const e2 = await runFault(u, plain, u.ctx());
  assert.ok(e2 instanceof EV.VerifyInterrupted, String(e2)); assert.equal(e2.kind, 'limit'); assert.equal(e2.limit, 'session');
  const st = rig(t, a, { plan: 'timeout', seams: { shouldAbort: () => true, abortPollMs: 50 } });
  const e3 = await runFault(st, plain, st.ctx());
  assert.ok(e3 instanceof EV.VerifyInterrupted, String(e3)); assert.equal(e3.kind, 'stop');
});

test('teardown: a detached grandchild in its own group carrying the browser TMPDIR is swept', async (t) => {
  const a = await app(t);
  const pidfile = path.join(tmp(t, 'ui-run-pid-'), 'gc.pid');
  const r = rig(t, a, { server: ['--grandchild', '--pidfile', pidfile] });
  const out = await EV.runUiScenario(plain, r.ctx());
  assert.equal(out.status, 'pass');
  const gc = Number(fs.readFileSync(pidfile, 'utf8'));
  assert.ok(gc > 1);
  for (let i = 0; i < 20 && alive(gc); i++) await sleep(50);
  assert.equal(alive(gc), false, 'the grandchild was killed by the environment-marker sweep');
});

test('exit cleanup (final review I1): the server group is killed by a registered cleanup on a signal mid-session; the lock is held until teardown', async (t) => {
  const a = await app(t);
  const cleanups = new Set(); const holds = { open: 0, taken: 0 };
  let fired = null; let sig = null;
  const seams = {
    registerCleanup: (fn) => { cleanups.add(fn); return () => cleanups.delete(fn); },
    holdLock: () => { holds.taken++; holds.open++; let done = false; return () => { if (!done) { done = true; holds.open--; } }; },
  };
  const r = rig(t, a, { fakeCfg: { toolDelayMs: 1500 }, seams });
  const base = r.ctx().seams.runSession;
  seams.runSession = (o) => {
    const p = base(o);
    // the driver is signalled while the session runs: proc's killAll runs every registered cleanup
    sig = (async () => {
      for (let i = 0; i < 100 && cleanups.size === 0; i++) await sleep(20);
      const tapDir = path.join(path.dirname(o.cwd), 'tap');
      const pgid = JSON.parse(fs.readFileSync(path.join(tapDir, 'server.pgid'), 'utf8')).pgid;
      fired = { registered: cleanups.size, openHolds: holds.open, pgid, aliveBefore: alive(pgid) };
      for (const fn of [...cleanups]) fn();
      for (let i = 0; i < 40 && alive(pgid); i++) await sleep(25);
      fired.aliveAfter = alive(pgid);
    })();
    return p;
  };
  await runFault(r, plain, r.ctx());
  await sig;
  assert.ok(fired, 'the cleanup was registered during the session');
  assert.equal(fired.registered, 1); assert.equal(fired.openHolds, 1, 'the lock is held while the session runs');
  assert.equal(fired.aliveBefore, true); assert.equal(fired.aliveAfter, false, 'the cleanup SIGKILLed the browser server group');
  assert.ok(r.rec.kills.some((k) => k[0] === fired.pgid && k[1] === 'SIGKILL'));
  assert.equal(cleanups.size, 0, 'the cleanup is dropped after teardown');
  assert.equal(holds.taken, 1); assert.equal(holds.open, 0, 'the hold is released once teardown confirmed nothing survived');
});

test('teardown: a survivor scan that throws is an escape (final review M9)', async (t) => {
  const a = await app(t);
  const r = rig(t, a, { seams: { survivorPids: () => { throw new Error('ps failed'); } } });
  const e = await runFault(r, plain, r.ctx());
  assert.ok(e && e.escaped === true, String(e));
  assert.equal(fs.existsSync(r.rec.temps[0]), true, 'kept for the escape');
});

test('teardown: a grandchild that clears its environment and leaves for / is reported escaped, and its run temp is kept', async (t) => {
  const a = await app(t);
  const pidfile = path.join(tmp(t, 'ui-run-pid-'), 'gc.pid');
  let open = 0;
  const r = rig(t, a, { server: ['--grandchild-clean', '--pidfile', pidfile], seams: { holdLock: () => { open++; return () => { open--; }; } } });
  t.after(() => assert.equal(open, 1, 'an escape keeps the lock record (the hold stays open)'));
  let gc = 0;
  t.after(() => { if (gc) { try { process.kill(gc, 'SIGKILL'); } catch { /* gone */ } } });
  const e = await runFault(r, plain, r.ctx());
  gc = Number(fs.readFileSync(pidfile, 'utf8'));
  assert.ok(e && e.escaped === true, String(e));
  assert.ok(alive(gc));
  assert.equal(fs.existsSync(r.rec.temps[0]), true, 'kept for the escape');
  assert.equal(r.rec.sessions.length, 1);
});

test('renderEvaluatorPrompt: the scenario data line holds setup, steps and expect with the token, no id, covers or start', () => {
  const p = EV.renderEvaluatorPrompt({ origin: 'http://127.0.0.1:5', startUrl: 'http://127.0.0.1:5/x', scenario: { ...deletion, start: '/x' }, canary: CANARY, runToken: 'fx-123456' });
  const line = /BEGIN SCENARIO DATA\n([^\n]*)\nEND SCENARIO DATA/.exec(p)[1];
  assert.deepEqual(JSON.parse(line), { setup: ['Add a row named fx-123456'], steps: ['Delete the row'], expect: [{ absent: 'The row fx-123456' }] });
  assert.equal(p.includes(CANARY), false);
  assert.match(p, /^Has setup: yes$/m); assert.match(p, /^Start URL: http:\/\/127\.0\.0\.1:5\/x$/m);
  assert.equal(p.includes('AC-3'), false); assert.equal(p.includes('S-3'), false);
});
