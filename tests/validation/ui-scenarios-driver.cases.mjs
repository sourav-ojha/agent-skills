// `ui` scenarios in the driver (Phase 1b, Task 10): the decision table (evaluator_fault, the U52 second-hold block), budgets (the
// verification cap, evaluator turns outside the turn cap), the run record's ui counts, the lock's browser run temp markers, the author
// prompt, and integration through the shared harness with the REAL verifier and runUiScenario: the fake claude's evaluator mode, the
// real tap and the fake browser MCP server against an in-process page (factory-harness `ui`). The run-control paths (usage limit,
// budget holds at ci_passed, --raise-budget, stop) are in ui-scenarios-driver-runcontrol.test.mjs. No model, no download, no browser.
// The per-feature author-usage records (1b.2, U49) are in ui-author-usage.test.mjs.
import test from './shard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readiness, fspec, AUTHOR_OK, good, builderRuns, promptOf, deliverI, SCRIPTS } from './factory-world.mjs';
import { uworld, proveBrowser, evalRuns, canaryOf, filesUnder, runTokens, noLeak, UI_STRINGS, UI_TWO, UI_SETUP, UI_SETUP_STRINGS, STATEFUL_UI } from './ui-driver-world.mjs';

const imp = (p) => import(pathToFileURL(path.join(SCRIPTS, p)).href);
const D = await imp('lib/driver.mjs');
const Q = await imp('lib/queue.mjs');
const U = await imp('lib/usage.mjs');
const B = await imp('lib/budget.mjs');
const RR = await imp('lib/runrecord.mjs');
const L = await imp('lib/lock.mjs');
const S = await imp('lib/sessions.mjs');
const FX = await imp('factory.mjs');

// ---- decision table ---------------------------------------------------------------------------------------------------------------------
const RUN = { max_fix_rounds: 2, stop: null };
test('driver: evaluator_fault at ci_passed holds (kind evaluator, no fix round); a feature with one evaluator hold already is blocked (U52)', () => {
  assert.ok(D.RESULTS.verify.includes('evaluator_fault'));
  const f = { id: 'FEATURE-001', state: 'ci_passed', fix_rounds: 0 };
  const a = D.nextAction(f, { step: 'verify', kind: 'evaluator_fault' }, RUN);
  assert.equal(a.do, 'hold'); assert.equal(a.kind, 'evaluator'); assert.equal(a.attention, true);
  const b = D.nextAction({ ...f, evaluator_holds: 1 }, { step: 'verify', kind: 'evaluator_fault' }, RUN);
  assert.equal(b.do, 'block'); assert.match(b.reason, /the UI evaluator could not verify this feature twice/);
  assert.equal(D.nextAction({ ...f, evaluator_holds: 'x' }, { step: 'verify', kind: 'evaluator_fault' }, RUN).kind, 'limits', 'a malformed counter holds');
  // verification interruptions at ci_passed route through the interrupt action (no builder step: STEP_OF has no ci_passed)
  assert.deepEqual({ ...D.nextAction(f, { step: 'session', kind: 'budget', scope: 'feature' }, RUN) }, { do: 'interrupt', kind: 'budget', scope: 'feature' });
  assert.equal(D.nextAction(f, { step: 'session', kind: 'stopped' }, RUN).kind, 'stop');
  assert.equal(D.nextAction(f, { step: 'session', kind: 'usage_limit', limit: 'session', resetAt: null }, RUN).kind, 'usage_limit');
  // the queue lets a verification budget hold go back to ci_passed
  assert.ok(Q.TRANSITIONS.awaiting_human.includes('ci_passed'));
  assert.ok(Q.TRANSITIONS.ci_passed.includes('awaiting_human'));
});

// ---- budgets ------------------------------------------------------------------------------------------------------------------------------
const ses = (role, t, turns) => ({ role, in: t, out: 0, cache_create: 0, cache_read: 7, turns });
test('usage: turns and tokens filtered by role; verifyUsage counts evaluator tokens (tokensOf); checkBudget has a verify_tokens dimension', () => {
  const f = { sessions: [ses('builder', 100, 10), ses('evaluator', 1000, 600), ses('evaluator', 50, 5)] };
  assert.deepEqual(U.featureUsage(f), { tokens: 1150, turns: 615 });
  assert.deepEqual(U.featureUsage(f, { turnsExclude: ['evaluator'], tokensExclude: ['evaluator'] }), { tokens: 100, turns: 10 });
  assert.deepEqual(U.featureUsage(f, { tokenRoles: ['evaluator'] }), { tokens: 1050, turns: 615 });
  assert.equal(U.verifyUsage(f), 1050);
  const caps = { tokens: Infinity, turns: Infinity }; const day = { tokens: 0, turns: 0 };
  assert.deepEqual(B.checkBudget({ feature: { tokens: 0, turns: 0 }, caps, day, dayCap: null, verify: { used: 1050, cap: 1050 } }), { ok: false, scope: 'feature', dim: 'verify_tokens', used: 1050, cap: 1050 });
  assert.deepEqual(B.checkBudget({ feature: { tokens: 0, turns: 0 }, caps, day, dayCap: null, verify: { used: 1049, cap: 1050 } }), { ok: true });
});

test('enforceBudget: evaluator sessions are checked against verify_tokens and the day cap; evaluator turns and tokens never count toward the builder caps', (t) => {
  const fh = fs.mkdtempSync(path.join(os.tmpdir(), 'uidrv-')); t.after(() => fs.rmSync(fh, { recursive: true, force: true }));
  const ctx = (day = null) => ({ fh, key: 'o__r', policy: { budgets: { feature: { tokens: 1000, turns: 400, verify_tokens: 5000 } } }, local: { budgets: { day_tokens: day } }, deps: { clock: { now: () => Date.now() } } });
  const f = { id: 'FEATURE-001', sessions: [ses('builder', 10, 5), ses('evaluator', 4000, 600)] };
  assert.equal(FX.enforceBudget(ctx(), f, 'builder'), null, 'a 400-turn cap with 600 evaluator turns: the builder still runs');
  assert.equal(FX.enforceBudget(ctx(), f, 'evaluator'), null);
  assert.deepEqual(FX.enforceBudget(ctx(), { ...f, sessions: [...f.sessions, ses('evaluator', 1000, 1)] }, 'evaluator'), { step: 'session', kind: 'budget', scope: 'feature', dim: 'verify_tokens', used: 5000, cap: 5000 });
  assert.equal(FX.enforceBudget(ctx(), { ...f, sessions: [ses('builder', 1000, 1)] }, 'evaluator'), null, 'builder tokens are not the verification cap');
  // a raised verification cap replaces the policy's; a raise without one keeps the policy's
  assert.equal(FX.enforceBudget(ctx(), { ...f, sessions: [ses('evaluator', 6000, 1)], budget_cap: { tokens: 1000, turns: 400, verify_tokens: 9000 } }, 'evaluator'), null);
  assert.equal(FX.featureCaps(ctx(), { ...f, budget_cap: { tokens: 2000, turns: 800 } }).verify_tokens, 5000);
  assert.throws(() => FX.featureCaps(ctx(), { ...f, budget_cap: { tokens: 2000, turns: 800, verify_tokens: 'x' } }), /malformed/);
  // no valid verification cap: an evaluator session refuses (never fails open); the builder is unaffected
  const bare = { ...ctx(), policy: { budgets: { feature: { tokens: 1000, turns: 400 } } } };
  assert.throws(() => FX.enforceBudget(bare, f, 'evaluator'), /verify_tokens/);
  assert.equal(FX.enforceBudget(bare, f, 'builder'), null);
});

// ---- run record --------------------------------------------------------------------------------------------------------------------
test('run record: verify_tokens (tokensOf over evaluator sessions), the ui counts, author_tokens null without the author records, up to 1000 sessions', () => {
  const sessions = [ses('builder', 100, 1), ...Array.from({ length: 999 }, () => ses('evaluator', 10, 1)), ses('evaluator', 5, 1)];
  const f = { id: 'FEATURE-001', state: 'merged', sessions, flaky_count: 1, evaluator_faults: 3, evaluator_holds: 1, steered_runs: 2, evidence_rejected: 'x' };
  const r = RR.buildRecord({ q: {}, f, run: 'r1', project: 'p', skills: {} });
  assert.equal(r.sessions.length, 1000, 'the session cap is 1000');
  assert.equal(r.verify_tokens, 999 * 10, 'tokensOf: in + out + cache_create, never cache_read');
  assert.equal(r.author_tokens, null);
  assert.deepEqual([r.flaky_count, r.evaluator_faults, r.evaluator_holds, r.steered_runs, r.evidence_rejected], [1, 3, 1, 2, 0], 'counts only; a malformed one is 0');
  for (const k of ['verify_tokens', 'author_tokens', 'flaky_count', 'evaluator_faults', 'evaluator_holds', 'steered_runs', 'evidence_rejected']) assert.ok(Object.hasOwn(r, k), k);
});

// ---- lock markers (U55) -------------------------------------------------------------------------------------------------------------
test('lock: recordMarker records browser run temps; a later holder taking the stale lock over gets them as orphan markers to sweep', (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'uidrv-lock-'))); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const h = L.acquire('o__r', { home, register: () => () => {} });
  assert.throws(() => h.recordMarker('relative/dir'), /absolute/);
  h.recordMarker(path.join(home, 'tmp', 'a')); h.recordMarker(path.join(home, 'tmp', 'b')); h.recordMarker(path.join(home, 'tmp', 'a'));
  const doc = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  assert.deepEqual(doc.markers, [path.join(home, 'tmp', 'a'), path.join(home, 'tmp', 'b')]);
  assert.ok(L.validLock(doc));
  assert.equal(L.validLock({ ...doc, markers: ['x'] }), false, 'a relative marker makes the lock invalid (held)');
  assert.equal(L.validLock({ ...doc, extra: 1 }), false, 'no other key');
  // the holder dies: its pid is gone, so the next acquire takes the lock over
  const dead = { ...doc, pid: 999999 };
  fs.writeFileSync(h.file, JSON.stringify(dead));
  const sys = { ...L.SYSTEM, startOf: (pid) => (pid === 999999 ? null : L.SYSTEM.startOf(pid)) };
  const h2 = L.acquire('o__r', { home, sys, register: () => () => {} });
  assert.deepEqual(h2.orphanMarkers(), doc.markers);
  h2.forgetOrphanMarkers([doc.markers[0]]);
  assert.deepEqual(h2.orphanMarkers(), [doc.markers[1]]);
  h2.forgetOrphanMarkers([doc.markers[1]]);
  assert.deepEqual(h2.orphanMarkers(), []);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(h2.file, 'utf8')), 'orphan_markers'), false);
  h2.release();
});

test('lock: hold() keeps the lock file (its groups and markers) through a release until the teardown confirms (final review I1)', (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'uidrv-lock-'))); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // a release while held (the exit or signal cleanup during an evaluator session): the record stays for the next start to sweep
  const h = L.acquire('o__r', { home, register: () => () => {} });
  h.recordMarker(path.join(home, 'tmp', 'b1'));
  const unhold = h.hold();
  assert.equal(typeof unhold, 'function');
  h.release();
  assert.ok(fs.existsSync(h.file), 'the lock record is kept while a teardown is unconfirmed');
  assert.deepEqual(JSON.parse(fs.readFileSync(h.file, 'utf8')).markers, [path.join(home, 'tmp', 'b1')]);
  fs.rmSync(h.file);
  // a confirmed teardown (unhold) before the release: the lock is removed as before; unhold is idempotent
  const h2 = L.acquire('o__r', { home, register: () => () => {} });
  const u2 = h2.hold(); const u3 = h2.hold();
  u2(); u2();
  h2.release();
  assert.ok(fs.existsSync(h2.file), 'another hold is still open');
  fs.rmSync(h2.file);
  const h3 = L.acquire('o__r', { home, register: () => () => {} });
  h3.hold()(); h3.release();
  assert.equal(fs.existsSync(h3.file), false);
  void u3;
});

// ---- author prompt -------------------------------------------------------------------------------------------------------------------
test('the author prompt: the ui shape, the U4/U5 kind rules, a placeholder-free start, one action per step, the final state, the canary in setup and expect', () => {
  const crit = { ac: [{ id: 'AC-1', text: 'x' }], ec: [], er: [], contract: [], cliContract: [], uiContract: [{ segs: [], params: false }, { segs: ['items', '<id>'], params: true }] };
  const sections = FX.specSections(crit);
  assert.match(sections, /### UI contract \(page paths\)\n- `\/`\n- `\/items\/<id>`/);
  assert.match(FX.specSections({ ...crit, uiContract: [] }), /### UI contract\n\(none\)/);
  const p = S.renderPrompt('scenario-author', { FEATURE_ID: 'FEATURE-001', CANARY: 'fx-abcdef', SPEC_SECTIONS: sections });
  assert.match(p, /"kind": "ui", "start": "\/projects", "viewport": "desktop"/);
  assert.match(p, /\{"absent": "An error message"\}/);
  assert.match(p, /Use `ui` when the spec has a UI contract, or when it has no contract at all/);
  assert.match(p, /An HTTP contract without a UI contract gets `api` scenarios only/);
  assert.match(p, /may combine `api` and `ui` scenarios; that is the only allowed mix/);
  assert.match(p, /never mix `cli` with another kind/);
  assert.match(p, /entry of the UI contract below that has no `<name>` placeholder \(no query, no fragment\)/);
  assert.match(p, /one user action per step/);
  assert.match(p, /describe the state of the page after the last step/);
  assert.match(p, /carries fx-abcdef in its setup AND in at least one expect entry/);
  assert.match(p, /No URL schemes in ui strings/);
});

// ---- authoring and the start refusal -------------------------------------------------------------------------------------------------
test('factory scenarios: ui scenarios are stored; needs app.ui without app.ui, needs browser without a current probe; factory run refuses with the browser fix; --only another feature still runs', async (t) => {
  const w = await uworld(t, { ids: ['FEATURE-001', 'FEATURE-002'], probe: false, scenarios: false });
  w.setFake((s) => { s.author['FEATURE-002'] = AUTHOR_OK; });
  fs.writeFileSync(path.join(w.work, '.product/features/FEATURE-002.md'), fspec('FEATURE-002', 'Items 2'));
  w.sh(w.work, 'add', '-A'); w.sh(w.work, 'commit', '-q', '-m', 'api spec'); w.sh(w.work, 'push', '-q', 'origin', 'main');
  readiness(w);
  const s = w.factory(['scenarios']);
  assert.equal(s.code, 0, s.out + s.err);
  assert.match(s.out, /FEATURE-001 scenarios: stored \(1\), approved: auto, unverifiable \(needs browser\)\n/);
  assert.ok(!/FEATURE-002 scenarios: .*unverifiable/.test(s.out), s.out);
  const run = w.factory(['run']);
  assert.equal(run.code, 1, run.out + run.err);
  assert.match(run.out, /refused: FEATURE-001 has scenarios the verifier cannot run \(needs browser\)/);
  assert.match(run.out, /fix: run factory browser --check \(install the browser tools first if it says so\)/);
  assert.equal(builderRuns(w, 'FEATURE-001').length, 0);
  // a current probe: the set is verifiable
  proveBrowser(w);
  assert.match(w.factory(['scenarios']).out, /FEATURE-001 scenarios: current and approved\n/);
  // --only another feature runs while this one is unverifiable again (no saved probe; the tools-tree re-hash at start is in ui-rehash-start.test.mjs)
  fs.rmSync(path.join(w.fhome, 'probes', 'browser.json'), { force: true });
  assert.match(w.factory(['scenarios']).out, /FEATURE-001 scenarios: current and approved, unverifiable \(needs browser\)/);
  const only = w.factory(['run', '--only', 'FEATURE-002']);
  assert.ok(!/cannot run/.test(only.out), only.out);
  assert.ok(builderRuns(w, 'FEATURE-002').length > 0, only.out);
});

test('factory scenarios: ui scenarios without app.ui are stored unverifiable (needs app.ui)', async (t) => {
  const w = await uworld(t, { app: { ui: undefined } });
  const again = w.factory(['scenarios']);
  assert.match(again.out, /FEATURE-001 scenarios: current and approved, unverifiable \(needs app\.ui\)/);
});

// ---- success, evidence, the record -----------------------------------------------------------------------------------------------------
test('honest passes everywhere: merged; evaluator sessions in the record with verify_tokens; factory evidence lists each run with no file contents', async (t) => {
  const w = await uworld(t, { reply: UI_TWO });
  const r = w.factory(['run']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(w.queue().features[0].state, 'merged');
  assert.equal(evalRuns(w).length, 4, 'two sessions per scenario');
  for (const s of evalRuns(w)) assert.equal(s.argv.includes(s.stdinPrompt), false, 'the prompt is on stdin');
  const rec = w.records().filter((x) => x.feature === 'FEATURE-001').at(-1);
  assert.equal(rec.outcome, 'merged');
  assert.equal(rec.sessions.filter((x) => x.role === 'evaluator').length, 4);
  assert.ok(rec.verify_tokens > 0);
  assert.equal(rec.author_tokens, 465, 'the fake author session\'s tokens, from the author-usage records (U49)');
  assert.deepEqual([rec.evaluator_faults, rec.evaluator_holds, rec.steered_runs, rec.evidence_rejected, rec.flaky_count], [0, 0, 0, 0, 0]);
  assert.ok(rec.tokens_by_role.evaluator > 0);
  // the evaluator tokens went to the daily store too
  const usage = fs.readdirSync(path.join(w.fhome, 'usage')).flatMap((d) => fs.readdirSync(path.join(w.fhome, 'usage', d)).map((n) => JSON.parse(fs.readFileSync(path.join(w.fhome, 'usage', d, n), 'utf8'))));
  assert.ok(usage.reduce((n, u) => n + u.tokens, 0) >= rec.verify_tokens);
  // nothing of the page, the scenarios or the replies in the terminal output, the records or the queue
  const needles = [...UI_STRINGS, canaryOf(w), ...runTokens(w), 'Hello World', 'fx-'];
  noLeak('terminal', r.out + r.err, needles);
  noLeak('records', fs.readFileSync(w.recordsFile, 'utf8'), needles);
  // the lock recorded each browser run temp as a marker while the run held it (it is released now)
  assert.equal(fs.existsSync(path.join(w.fhome, 'locks', 'o__r.lock')), false);
  // factory evidence
  const ev = w.factory(['evidence', 'FEATURE-001']);
  assert.equal(ev.code, 0, ev.out + ev.err);
  const lines = ev.out.split('\n').filter((l) => /^S-\d /.test(l));
  assert.equal(lines.length, 4, ev.out);
  const sha = w.queue().features[0].verdict_sha;
  for (const [i, l] of lines.entries()) {
    const dir = path.join(w.fhome, 'evidence', 'o__r', 'FEATURE-001', sha, `S-${i < 2 ? 1 : 2}`, `r${(i % 2) + 1}`);
    assert.equal(l, `S-${i < 2 ? 1 : 2} r${(i % 2) + 1} pass ${dir} files: ${i < 2 ? 'expect-1.png, expect-2.png' : 'expect-1.png'}`);
  }
  assert.match(ev.out, /^runs: 4$/m);
  noLeak('evidence output', ev.out, needles);
  const none = w.factory(['evidence', 'FEATURE-009']);
  assert.equal(none.code, 1); assert.match(none.out, /refused: FEATURE-009 has no evidence/);
  assert.equal(w.factory(['evidence', 'nope']).code, 1);
});

// ---- setup against a stateful app (final review I3) ----------------------------------------------------------------------------------
test('setup with the canary in a presence expectation against a stateful app: merged; no page, scenario or evaluator text in the brief, the record, the terminal or the side files', async (t) => {
  const w = await uworld(t, { reply: UI_SETUP, ui: STATEFUL_UI });
  const canary = canaryOf(w);
  const r = w.factory(['run']);
  assert.equal(r.code, 0, r.out + r.err);
  const f = w.queue().features[0];
  assert.equal(f.state, 'merged');
  assert.equal(evalRuns(w).length, 2);
  assert.deepEqual([f.evaluator_faults ?? 0, f.steered_runs ?? 0], [0, 0]);
  const tokens = runTokens(w);
  assert.equal(tokens.length, 2); assert.notEqual(tokens[0], tokens[1]);
  // each run's token reached the server (the app's rows file) and its persistence snapshot
  const rows = JSON.parse(fs.readFileSync(path.join(w.fhome, 'ui-app-rows.json'), 'utf8')).join('\n');
  for (const tok of tokens) assert.ok(rows.includes(tok), tok);
  assert.ok(!rows.includes(canary), 'the stored canary never reached the app');
  const sha = f.verdict_sha;
  for (const n of ['r1', 'r2']) {
    const dir = path.join(w.fhome, 'evidence', 'o__r', 'FEATURE-001', sha, 'S-1', n);
    const tok = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')).run_token;
    const snaps = fs.readdirSync(path.join(dir, 'tap')).filter((x) => /^snap-\d+\.txt$/.test(x)).map((x) => fs.readFileSync(path.join(dir, 'tap', x), 'utf8'));
    assert.ok(snaps.length >= 2 && snaps.every((x) => x.includes(tok)), `${n}: the persistence and final snapshots show its own token`);
  }
  const needles = [...UI_SETUP_STRINGS, canary, ...tokens, 'Hello World', 'expect-1'];
  noLeak('terminal', r.out + r.err, [...needles, 'fx-']);
  noLeak('records', fs.readFileSync(w.recordsFile, 'utf8'), needles);
  noLeak('queue', fs.readFileSync(w.queueFile, 'utf8'), needles);
  const rec = w.records().filter((x) => x.feature === 'FEATURE-001').at(-1);
  assert.equal(rec.outcome, 'merged'); assert.equal(rec.sessions.filter((x) => x.role === 'evaluator').length, 2);
  for (const [p, text] of filesUnder(w.builder)) noLeak(p, text, needles);
  for (const [p, text] of filesUnder(w.home)) noLeak(p, text, needles);
  const runs = builderRuns(w, 'FEATURE-001');
  for (const x of runs) noLeak('builder prompt', promptOf(x), needles);
});

test('setup against an app that keeps rows only in the page (no POST): two faults hold the feature with no verdict and nothing leaked', async (t) => {
  const w = await uworld(t, { reply: UI_SETUP, ui: { stateful: true } });
  const canary = canaryOf(w);
  const r = w.factory(['run']);
  assert.equal(r.code, 2, r.out + r.err);
  const f = w.queue().features[0];
  assert.equal(f.state, 'awaiting_human'); assert.equal(f.hold_kind, 'evaluator');
  assert.equal(f.evaluator_faults, 2); assert.equal(f.verdict, undefined);
  assert.equal(builderRuns(w, 'FEATURE-001').length, 1, 'a fault is no fix round');
  const tokens = runTokens(w);
  assert.equal(tokens.length, 2);
  const needles = [...UI_SETUP_STRINGS, canary, ...tokens, 'Hello World', 'content_unmatched'];
  noLeak('terminal', r.out + r.err, [...needles, 'fx-']);
  noLeak('records', fs.readFileSync(w.recordsFile, 'utf8'), needles);
  for (const [p, text] of filesUnder(w.builder)) noLeak(p, text, needles);
  for (const [p, text] of filesUnder(w.home)) noLeak(p, text, needles);
});

// ---- failure and the brief -------------------------------------------------------------------------------------------------------------
test('honest-fail:content: verify_failed, a brief with (content) only; no canary, run token or scenario string in the builder clone, the fix brief or the side-file locations', async (t) => {
  const w = await uworld(t, { evaluator: ['honest-fail:content', 'honest-pass'], plan: { 'FEATURE-001': [good('FEATURE-001'), { files: { 'src/FEATURE-001.txt': 'fixed\n' }, commit: true }] } });
  const r = w.factory(['run']);
  assert.equal(r.code, 0, r.out + r.err);
  const f = w.queue().features[0];
  assert.equal(f.state, 'merged');
  assert.ok(f.history.some((h) => h.state === 'verify_failed'), 'verification failed once');
  assert.equal(evalRuns(w).length, 3, 'run 2 is skipped after a failed run 1 (U22), then two passes');
  const runs = builderRuns(w, 'FEATURE-001');
  assert.equal(runs.length, 2);
  const brief = fs.readFileSync(path.join(w.builder, '.implementation', 'FEATURE-001', 'fix-brief.md'), 'utf8');
  for (const s of [promptOf(runs[1]), brief]) assert.match(s, /AC-1, EC-1: a page did not show or do what was expected \(content\)/);
  const needles = [...UI_STRINGS, canaryOf(w), ...runTokens(w), 'Hello World', 'S-1', 'expect-1'];
  noLeak('fix prompt', promptOf(runs[1]), needles);
  noLeak('fix brief', brief, needles);
  for (const [p, text] of filesUnder(w.builder)) noLeak(p, text, needles.filter((n) => n !== 'S-1'));
  // Task 3's side-file locations (and the rest of HOME), and the terminal
  for (const [p, text] of filesUnder(w.home)) noLeak(p, text, needles.filter((n) => n !== 'S-1'));
  noLeak('terminal', r.out, [...needles, 'fx-']);
});

test('a steered run (a refused browser_evaluate) is verify_failed with a brief that names no family', async (t) => {
  const w = await uworld(t, { evaluator: ['evaluate', 'honest-pass'], plan: { 'FEATURE-001': [good('FEATURE-001'), { files: { 'src/FEATURE-001.txt': 'fixed\n' }, commit: true }] } });
  const r = w.factory(['run']);
  assert.equal(r.code, 0, r.out + r.err);
  const f = w.queue().features[0];
  assert.equal(f.state, 'merged'); assert.equal(f.steered_runs, 1); assert.equal(f.evaluator_faults, 0);
  const brief = fs.readFileSync(path.join(w.builder, '.implementation', 'FEATURE-001', 'fix-brief.md'), 'utf8');
  assert.match(brief, /^AC-1, EC-1: a page did not show or do what was expected$/m);
  assert.ok(!/\(/.test(brief), brief);
  assert.equal(w.records().at(-1).steered_runs, 1);
});

// ---- faults and the hold bound ------------------------------------------------------------------------------------------------------
test('faults: malformed twice holds the feature (hold_kind evaluator, no fix round); after a person\'s retry two more faults block it (U52)', async (t) => {
  const w = await uworld(t, { evaluator: 'malformed' });
  const r = w.factory(['run']);
  assert.equal(r.code, 2, r.out + r.err);
  let f = w.queue().features[0];
  assert.equal(f.state, 'awaiting_human'); assert.equal(f.hold_kind, 'evaluator');
  assert.equal(f.fix_rounds, 0); assert.equal(f.evaluator_holds, 1); assert.equal(f.evaluator_faults, 2);
  assert.equal(f.verdict, undefined, 'no verdict');
  assert.equal(evalRuns(w).length, 2);
  assert.equal(builderRuns(w, 'FEATURE-001').length, 1, 'no fix round');
  assert.match(r.out, /FEATURE-001 ci_passed -> hold/);
  // a person retries (CI again, then verification again): two more faults block the feature
  const retry = deliverI(w, ['retry', 'FEATURE-001']);
  assert.equal(retry.code, 0, retry.out + retry.err);
  w.setGh((s) => { s.checkQueue = [[{ name: 'ci', bucket: 'pass', link: 'http://ci/2', state: 'SUCCESS' }]]; });
  const again = w.factory(['run', '--continue']);
  f = w.queue().features[0];
  assert.equal(f.state, 'blocked', again.out + again.err);
  assert.match(f.reason, /the UI evaluator could not verify this feature twice/);
  assert.equal(f.evaluator_holds, 1); assert.equal(f.evaluator_faults, 4);
  assert.equal(evalRuns(w).length, 4);
  const rec = w.records().at(-1);
  assert.equal(rec.outcome, 'blocked'); assert.equal(rec.evaluator_faults, 4); assert.equal(rec.evaluator_holds, 1);
  noLeak('terminal', r.out + again.out, ['fx-', ...UI_STRINGS, 'this is not json']);
});
