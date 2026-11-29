// Run control around ui verification (Phase 1b, Task 10): a usage limit, a budget hold (the U48 preflight) and a stop at ci_passed,
// --raise-budget releasing a ci_passed hold (the verification cap, evaluator turns outside the turn cap), and no WIP commit at
// ci_passed. Through the shared harness with the real verifier, runUiScenario, the fake claude's evaluator mode, the real tap and the
// fake browser MCP server. The checkpoint (U31) keeps the finished runs across an interruption: --continue runs only the runs that were not finished.
import test from './shard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bg, until, sleep, deliverI, builderRuns, lockDoc, alive, SCRIPTS } from './factory-world.mjs';
import { uworld, evalRuns } from './ui-driver-world.mjs';
import { EVALUATOR_ESTIMATE_TOKENS as EST } from '../../skills/delivery-orchestrator/core/scripts/lib/evaluator.mjs';

// The builder clone's feature branch head and its commit subjects: a WIP commit would show as "wip(<ID>): interrupted (...)".
const branchOf = (w) => {
  const f = w.queue().features[0];
  return { head: w.sh(w.builder, 'rev-parse', f.branch), log: w.sh(w.builder, 'log', '--format=%s', f.branch) };
};
const noWip = (w, before) => {
  const now = branchOf(w);
  assert.equal(now.head, before.head, 'the builder branch head is unchanged');
  assert.ok(!/^wip\(/m.test(now.log), now.log);
};

test('a usage limit on evaluator session 2 stops the run at ci_passed with no verdict and no WIP commit; --continue verifies again and merges', async (t) => {
  const w = await uworld(t, { evaluator: ['honest-pass', 'usage-limit', 'honest-pass'] });
  const r = w.factory(['run']);
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.out, /^stopped: usage_limit$/m);
  const f = w.queue().features[0];
  assert.equal(f.state, 'ci_passed'); assert.equal(f.verdict, undefined);
  assert.equal(f.interrupted, undefined, 'no builder step was interrupted');
  assert.equal(evalRuns(w).length, 2);
  assert.equal(f.sessions.filter((s) => s.role === 'evaluator').length, 2, 'both evaluator sessions recorded');
  assert.ok(!/^wip\(/m.test(w.sh(w.builder, 'log', '--format=%s', f.branch)));
  const head = w.sh(w.builder, 'rev-parse', f.branch);
  const c = w.factory(['run', '--continue']);
  assert.equal(c.code, 0, c.out + c.err);
  assert.equal(w.queue().features[0].state, 'merged');
  // U31: run 1 finished before the limit, so the checkpoint keeps it: after --continue only run 2 runs (2 sessions before, 1 after)
  assert.equal(evalRuns(w).length, 3);
  assert.equal(w.sh(w.builder, 'rev-parse', f.branch), head, 'no WIP commit');
  assert.equal(builderRuns(w, 'FEATURE-001').length, 1);
});

test('budget: the U48 preflight parks the feature at ci_passed before any evaluator session; --raise-budget (600 evaluator turns, and builder turns past the 400-turn cap) continues it at ci_passed and verification merges', async (t) => {
  const w = await uworld(t, { config: { budgets: { feature: { tokens: 3000000, turns: 400, verify_tokens: 10000 } } } });
  const r = w.factory(['run']);
  assert.equal(r.code, 2, r.out + r.err);
  let f = w.queue().features[0];
  assert.equal(f.state, 'awaiting_human'); assert.equal(f.hold_kind, 'budget'); assert.deepEqual(f.budget_hold, { from: 'ci_passed' });
  assert.equal(f.interrupted, undefined);
  assert.equal(evalRuns(w).length, 0, 'no evaluator session started');
  assert.match(f.reason, /feature budget reached: verify_tokens 465 of 10000/);
  const before = branchOf(w);
  assert.ok(!/^wip\(/m.test(before.log), before.log);
  // the queue allows awaiting_human -> ci_passed only for this budget hold (deliver unhold refuses another target)
  assert.equal(deliverI(w, ['unhold', 'FEATURE-001', '--to', 'building'], { FACTORY_DRIVER_PID: String(process.pid) }).code, 1);
  // a raise that would not help is refused with the queue unchanged
  const q0 = fs.readFileSync(w.queueFile, 'utf8');
  const lowCap = 2 * EST - 1, need = 2 * EST; // one ui scenario: 2 sessions x the estimate
  assert.ok(lowCap > 10000);
  const low = w.factory(['run', '--raise-budget', `FEATURE-001=${lowCap}`]);
  assert.equal(low.code, 1, low.out); assert.match(low.out, new RegExp(`refused: the raised verification cap of FEATURE-001 \\(verify_tokens ${lowCap}\\) leaves less than the expected cost of its ui verification \\(${need} for 1 ui scenario\\(s\\), 465 used\\)`));
  assert.match(low.out, new RegExp(`fix: pass a larger cap: factory run --raise-budget FEATURE-001=${need + 465}`));
  assert.equal(fs.readFileSync(w.queueFile, 'utf8'), q0);
  // 600 evaluator turns (an earlier verification) do not count toward the 400-turn builder cap; neither does a builder session that
  // overshot it (enforceBudget checks before a session only): verification uses no builder turns (final review I2)
  const q = w.queue();
  q.features[0].sessions.push({ role: 'evaluator', id: null, in: 10, out: 0, cache_create: 0, cache_read: 0, turns: 600, cost_usd: null });
  q.features[0].sessions.push({ role: 'builder', id: null, in: 10, out: 0, cache_create: 0, cache_read: 0, turns: 450, cost_usd: null });
  fs.writeFileSync(w.queueFile, JSON.stringify(q));
  const up = w.factory(['run', '--raise-budget', 'FEATURE-001=2000000']);
  assert.equal(up.code, 0, up.out + up.err);
  assert.match(up.out, /^FEATURE-001 budget raised: verify_tokens 2000000; continuing at ci_passed$/m);
  f = w.queue().features[0];
  assert.equal(f.state, 'merged');
  assert.deepEqual(f.budget_cap, { tokens: 3000000, turns: 400, verify_tokens: 2000000 });
  assert.equal(evalRuns(w).length, 2);
  assert.equal(builderRuns(w, 'FEATURE-001').length, 1, 'the raise never re-ran the builder');
  assert.ok(f.history.some((h) => h.state === 'ci_passed' && /budget hold released/.test(h.reason || '')));
  noWip(w, before);
  const rec = w.records().at(-1);
  assert.equal(rec.budget_hit, true); assert.ok(rec.verify_tokens > 0);
});

test('budget: a hold mid-way (the verification cap reached after evaluator session 1) parks the feature at ci_passed with no WIP commit; a raise finishes it', async (t) => {
  // 300000 passes the preflight for one scenario (2 x EVALUATOR_ESTIMATE_TOKENS, nothing used yet); session 1 alone then costs 400345 (tokensOf: 400000 + 45 + 300).
  const w = await uworld(t, { config: { budgets: { feature: { tokens: 3000000, turns: 400, verify_tokens: 300000 } } } });
  w.setFake((s) => { s.evaluatorTokens = 400000; });
  const r = w.factory(['run']);
  assert.equal(r.code, 2, r.out + r.err);
  const f = w.queue().features[0];
  assert.equal(f.state, 'awaiting_human'); assert.equal(f.hold_kind, 'budget'); assert.deepEqual(f.budget_hold, { from: 'ci_passed' });
  assert.equal(evalRuns(w).length, 1, 'session 2 never started');
  assert.equal(f.verdict, undefined);
  assert.match(f.reason, /feature budget reached: verify_tokens 400810 of 300000/);
  // the evaluator tokens are the verification cap's, not the builder's (3M): the builder cap is untouched
  assert.ok(!/feature budget reached: tokens/.test(r.out));
  assert.ok(!/^wip\(/m.test(w.sh(w.builder, 'log', '--format=%s', f.branch)));
  const head = w.sh(w.builder, 'rev-parse', f.branch);
  const up = w.factory(['run', '--raise-budget', 'FEATURE-001=2000000']);
  assert.equal(up.code, 0, up.out + up.err);
  assert.equal(w.queue().features[0].state, 'merged');
  assert.equal(w.sh(w.builder, 'rev-parse', f.branch), head);
});

test('factory stop --now during an evaluator session (a timeout plan) ends it: the run stops, the feature stays ci_passed with no verdict and no WIP commit', async (t) => {
  const w = await uworld(t, { evaluator: 'timeout' });
  const run = bg(w, ['run']);
  await until(() => evalRuns(w).length >= 1, 'the evaluator session', 120000);
  await sleep(300);
  const head = w.sh(w.builder, 'rev-parse', w.queue().features[0].branch);
  const s = w.factory(['stop', '--now']);
  assert.equal(s.code, 0, s.out);
  const done = await run.done;
  assert.equal(done.code, 2, done.out);
  assert.match(done.out, /^stopped: stop$/m);
  const f = w.queue().features[0];
  assert.equal(f.state, 'ci_passed'); assert.equal(f.verdict, undefined); assert.equal(f.interrupted, undefined);
  assert.equal(f.evaluator_faults ?? 0, 0, 'a stop is no fault');
  assert.equal(evalRuns(w).length, 1);
  assert.equal(w.sh(w.builder, 'rev-parse', f.branch), head);
  assert.ok(!/^wip\(/m.test(w.sh(w.builder, 'log', '--format=%s', f.branch)));
  // nothing of the browser is left: no run temp, no server
  const tmp = path.join(w.fhome, 'tmp');
  assert.deepEqual(fs.existsSync(tmp) ? fs.readdirSync(tmp) : [], []);
});

// Final review I1: the browser server runs in its own group (the tap detaches it), so the SIGKILL of the claude group does not reach
// it. A SIGTERM to the driver mid-session must still kill that group, and the lock must keep its record (group and marker).
test('SIGTERM to the driver during an evaluator session kills the browser server group; the lock keeps its group and marker record', async (t) => {
  // --linger: a server that does not exit on stdin EOF (A6 unmeasured), so only the group kill can stop it
  const w = await uworld(t, { evaluator: 'timeout', ui: { server: ['--linger'] } });
  const run = bg(w, ['run']);
  t.after(() => { try { run.child.kill('SIGKILL'); } catch { /* gone */ } });
  const evDir = path.join(w.fhome, 'run', 'evaluator');
  let pgid = 0;
  await until(() => {
    let ds = []; try { ds = fs.readdirSync(evDir); } catch { return false; }
    for (const d of ds) { try { pgid = JSON.parse(fs.readFileSync(path.join(evDir, d, 'tap', 'server.pgid'), 'utf8')).pgid; return true; } catch { /* not yet */ } }
    return false;
  }, 'the browser server group', 120000);
  t.after(() => { try { process.kill(-pgid, 'SIGKILL'); } catch { /* gone */ } });
  await until(() => (lockDoc(w)?.groups || []).some((g) => g.pgid === pgid), 'the server group in the lock');
  assert.equal(alive(pgid), true);
  run.child.kill('SIGTERM');
  const done = await run.done;
  assert.equal(done.code, 143, done.out);
  for (let i = 0; i < 40 && alive(pgid); i++) await sleep(50);
  assert.equal(alive(pgid), false, 'the browser server group was killed by the exit cleanup');
  const doc = lockDoc(w);
  assert.ok(doc, 'the lock file is kept (the teardown was not confirmed)');
  assert.ok(doc.groups.some((g) => g.pgid === pgid), 'its server group is still recorded');
  assert.ok((doc.markers || []).some((m) => m.startsWith(path.join(fs.realpathSync(w.fhome), 'tmp') + path.sep)), 'its browser run temp is still recorded');
});

test('U55: a dead driver\'s browser run temp (a lock marker) is swept at the next start: the process carrying it in TMPDIR is killed and the dir removed', async (t) => {
  const { spawn } = await import('node:child_process');
  const L = await import(path.join(SCRIPTS, 'lib', 'lock.mjs'));
  const w = await uworld(t);
  const brun = path.join(w.fhome, 'tmp', 'run-deadbeef');
  fs.mkdirSync(brun, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(brun, 'x'), 'x');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { detached: true, stdio: 'ignore', env: { PATH: '/usr/bin:/bin', TMPDIR: brun, HOME: path.join(brun, 'home') } });
  const exited = new Promise((res) => child.on('exit', (code, sig) => res(sig)));
  t.after(() => { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } });
  // the lock of a driver that died mid-session: its pid is gone, its browser run temp is still recorded
  fs.mkdirSync(path.join(w.fhome, 'locks'), { recursive: true, mode: 0o700 });
  const { spawnSync } = await import('node:child_process');
  const gone = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim(); // a pid that exited
  const lock = { v: 1, pid: Number(gone), start: L.SYSTEM.startOf(process.pid), token: 'a'.repeat(32), groups: [], orphans: [], markers: [brun] };
  assert.ok(L.validLock(lock));
  fs.writeFileSync(path.join(w.fhome, 'locks', 'o__r.lock'), JSON.stringify(lock), { mode: 0o600 });
  const r = w.factory(['run']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(await Promise.race([exited, sleep(5000).then(() => 'alive')]), 'SIGKILL', 'the process carrying the marker was killed');
  assert.equal(fs.existsSync(brun), false, 'the run temp was removed');
  assert.equal(w.queue().features[0].state, 'merged');
});
