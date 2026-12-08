// Phase 1c Task 14: infra-soak.mjs's deterministic parts: the kill rotation, the phase hook (where the kill lands), the wrapped
// service handles and seams, the arguments and the summary. The soak itself (real Docker, real sandbox, SIGKILL) is run by hand:
//   node skills/delivery-orchestrator/core/scripts/infra-soak.mjs tests/fixtures/factory-apps/multi --runs 50
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { REPO } from './helpers.mjs';

const SCRIPTS = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts');
const S = await import(path.join(SCRIPTS, 'infra-soak.mjs'));
const F = await import(path.join(SCRIPTS, 'factory.mjs'));

class Blocked extends Error {}
const hookFor = (target) => {
  const lines = [];
  const hook = S.makeHook({ target, emit: (l) => lines.push(l), block: () => { throw new Blocked(); } });
  return { hook, lines };
};

test('kill rotation: 50 runs kill every phase at least 4 times, at enter, mid and exit, and the last occurrence too', () => {
  const plans = Array.from({ length: 50 }, (_, i) => S.killPlan(i));
  for (const p of S.PHASES) {
    const mine = plans.filter((x) => x.phase === p);
    assert.ok(mine.length >= 4, `${p}: ${mine.length}`);
    for (const pt of S.POINTS) assert.ok(mine.some((x) => x.point === pt), `${p} ${pt}`);
    assert.ok(mine.some((x) => x.occ === S.MAX_OCC[p]), `${p} last occurrence`);
    for (const x of mine) assert.ok(x.occ >= 1 && x.occ <= S.MAX_OCC[p]);
  }
  assert.deepEqual(S.killPlan(0), { phase: 'provision', point: 'enter', occ: 1 });
  assert.deepEqual(S.killPlan(11), { phase: 'provision', point: 'mid', occ: 1 });
  assert.deepEqual(S.killPlan(22 + 6), { phase: 'start', point: 'exit', occ: 1 });
  assert.deepEqual(S.killPlan(33 + 9), { phase: 'stop', point: 'enter', occ: 8 });
});

test('phase hook: enter blocks before the phase runs, exit after it, mid signals and lets it run; other occurrences pass', async () => {
  // enter: the phase body never runs
  let ran = 0;
  let h = hookFor({ phase: 'seed', point: 'enter', occ: 2 });
  const seed = h.hook.wrap('seed', async () => { ran++; return 'ok'; });
  assert.equal(await seed(), 'ok'); // occurrence 1 is not the target
  await assert.rejects(seed(), Blocked);
  assert.equal(ran, 1);
  assert.deepEqual(h.lines, ['PHASE seed enter 1', 'PHASE seed exit 1', 'PHASE seed enter 2', 'KILL seed enter 2']);
  // exit: the body ran, then the driver blocks before returning
  ran = 0;
  h = hookFor({ phase: 'provision', point: 'exit', occ: 1 });
  await assert.rejects(h.hook.wrap('provision', async () => { ran++; })(), Blocked);
  assert.equal(ran, 1);
  assert.deepEqual(h.lines.slice(-2), ['PHASE provision exit 1', 'KILL provision exit 1']);
  // mid: the kill is announced at entry and the body runs on (the parent's SIGKILL lands while it runs)
  h = hookFor({ phase: 'ready', point: 'mid', occ: 1 });
  assert.equal(await h.hook.wrap('ready', async () => true)(), true);
  assert.deepEqual(h.lines, ['PHASE ready enter 1', 'KILL ready mid 1', 'PHASE ready exit 1']);
  // a sync phase (process start)
  h = hookFor({ phase: 'start', point: 'exit', occ: 1 });
  assert.throws(() => h.hook.wrapSync('start', () => 7)(), Blocked);
  await assert.rejects(S.makeHook({ emit: () => {}, block: () => {} }).wrap('nope', async () => {})(), /unknown phase/);
});

// Fake handles shaped like services.mjs's: methods non-enumerable and non-configurable, secrets non-enumerable.
function fakeServices(calls) {
  const def = (o, k, v) => Object.defineProperty(o, k, { value: v, enumerable: false });
  const pg = { port: 5001, ownerUrl: null, appUrl: null, containerId: 'a'.repeat(12) };
  def(pg, 'adminPassword', 'pw');
  def(pg, 'bootstrap', async () => { calls.push('pg.bootstrap'); pg.ownerUrl = 'postgres://o@127.0.0.1:5001/app'; });
  def(pg, 'snapshotTemplate', async () => { calls.push('pg.snapshot'); });
  def(pg, 'cloneFromTemplate', async () => { calls.push('pg.clone'); });
  def(pg, 'assertClean', async () => { calls.push('pg.assertClean'); });
  const rd = { port: 6001, url: null, containerId: 'b'.repeat(12) };
  def(rd, 'bootstrap', async () => { calls.push('redis.bootstrap'); });
  def(rd, 'restart', async () => { calls.push('redis.restart'); rd.port = 6002; });
  const svc = { postgres: pg, redis: rd };
  def(svc, 'stop', async () => { calls.push('stop'); });
  return svc;
}

test('wrapped handles: the lifecycle methods go through the hook, everything else (ports moved by a restart included) reads through', async () => {
  const calls = []; const infos = [];
  const { hook, lines } = hookFor(null);
  const svc = fakeServices(calls);
  const w = S.wrapHandles(svc, hook, (o) => infos.push(o));
  assert.deepEqual(Object.keys(w), ['postgres', 'redis'], 'stop stays non-enumerable');
  assert.equal(w.postgres.port, 5001);
  assert.equal(w.postgres.containerId, 'a'.repeat(12));
  assert.equal(w.postgres.adminPassword, 'pw');
  await w.postgres.bootstrap(); await w.redis.bootstrap();
  assert.equal(w.postgres.ownerUrl, 'postgres://o@127.0.0.1:5001/app', 'set on the original, read through the wrapper');
  await w.postgres.snapshotTemplate(); await w.postgres.cloneFromTemplate(); await w.postgres.assertClean(); await w.redis.restart();
  assert.equal(w.redis.port, 6002);
  assert.deepEqual(infos, [{ port: 6002, service: 'redis' }]);
  await w.stop();
  assert.deepEqual(calls, ['pg.bootstrap', 'redis.bootstrap', 'pg.snapshot', 'pg.clone', 'pg.assertClean', 'redis.restart', 'stop']);
  assert.deepEqual(lines.filter((l) => l.includes('enter')), ['PHASE bootstrap enter 1', 'PHASE bootstrap enter 2', 'PHASE snapshot enter 1', 'PHASE reset enter 1', 'PHASE reset enter 2', 'PHASE teardown enter 1']);
});

test('instrumented seams: each verification step is named (migrate vs seed by the config argv) and reports run id and ports', async () => {
  const calls = []; const infos = [];
  const { hook, lines } = hookFor({ phase: 'scenario', point: 'enter', occ: 1 });
  const real = {
    provision: async (specs, o) => { calls.push(['provision', o.runId]); return fakeServices(calls); },
    runSandboxed: async (argv) => { calls.push(['run', argv.join(' ')]); return { code: 0 }; },
    startSandboxed: (argv, o) => { calls.push(['start', o.env.PORT]); return { pgid: 4242 }; },
    waitReady: async () => true,
    runApiScenario: async () => ({ status: 'pass' }),
    stopApp: async () => {},
  };
  const s = S.instrumentSeams(hook, real, { phaseArgv: { migrate: ['node', 'migrate.mjs'], seed: ['node', 'seed.mjs'] }, info: (o) => infos.push(o) });
  const svc = await s.provision({}, { runId: 'v-abc' });
  assert.equal(typeof svc.postgres.bootstrap, 'function');
  await s.runSandboxed(['node', 'migrate.mjs'], {});
  await s.runSandboxed(['node', 'seed.mjs'], {});
  assert.deepEqual(s.startSandboxed(['node', 'api.mjs'], { env: { PORT: '7001' } }), { pgid: 4242 });
  assert.equal(await s.waitReady({}, {}), true);
  await s.stopApp({});
  await assert.rejects(s.runApiScenario({}, 'http://x'), Blocked);
  assert.deepEqual(infos, [{ runId: 'v-abc' }, { port: 5001, service: 'postgres' }, { port: 6001, service: 'redis' }, { port: 7001 }, { pgid: 4242 }]);
  assert.deepEqual(lines.filter((l) => l.startsWith('PHASE') && l.includes(' enter ')).map((l) => l.split(' ')[1]), ['provision', 'migrate', 'seed', 'start', 'ready', 'stop', 'scenario']);
});

test('arguments, summary and row format', () => {
  assert.deepEqual(S.parseArgs(['fx']), { dir: 'fx', runs: 50, out: null, from: 1 });
  assert.deepEqual(S.parseArgs(['fx', '--runs', '3', '--from', '7', '--out', 'r.json']), { dir: 'fx', runs: 3, out: 'r.json', from: 7 });
  for (const bad of [[], ['fx', '--runs', '0'], ['fx', '--runs', 'x'], ['fx', '--from', '0'], ['fx', '--out'], ['fx', '--nope'], ['a', 'b']]) assert.throws(() => S.parseArgs(bad), S.UsageError, bad.join(' '));
  const rows = [
    { i: 0, ...S.killPlan(0), delivered: true, leftovers: {} },
    { i: 1, ...S.killPlan(1), delivered: true, leftovers: { processes: ['pid 1'], listeners: ['127.0.0.1:1'] } },
    { i: 2, ...S.killPlan(2), delivered: false, outcome: 'done:pass', leftovers: {} },
  ];
  const s = S.summarize(rows);
  assert.equal(s.iterations, 3); assert.equal(s.delivered, 2); assert.equal(s.dirty, 1); assert.equal(s.clean, false);
  assert.equal(s.leftovers.processes, 1); assert.equal(s.leftovers.containers, 0);
  assert.deepEqual(s.coverage.provision, { enter: 1, mid: 0, exit: 0 });
  assert.equal(S.summarize([rows[0]]).clean, true);
  assert.equal(S.summarize([]).clean, false);
  assert.match(S.formatRow(rows[1]), /bootstrap .* killed .*listeners,processes/);
  assert.match(S.formatRow(rows[2]), /done:pass/);
});

test('the factory start sweep the soak calls is exported', () => {
  assert.equal(typeof F.sweep, 'function');
  assert.equal(typeof F.dockerSweep, 'function');
  assert.equal(typeof F.verifySeamsFor, 'function');
});

// Review I-1: Ctrl-C or SIGTERM mid-iteration. The driver's pid is known from its spawn and each run id as its INFO line arrives (not
// when the iteration ends), so the signal path kills the driver and cleans exactly the running iteration's factory.run objects.
test('signal path: the driver pid and run ids are known while it runs; SIGINT kills it and cleans those run ids; once only; SIGTERM exits 143', async (t) => {
  const fs = await import('node:fs'); const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soak-sig-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'driver.mjs');
  fs.writeFileSync(fake, "import fs from 'node:fs';\nfs.writeSync(3, 'PHASE provision enter 1\\nINFO {\"runId\":\"v-soak1\"}\\nINFO {\"port\":41234}\\n');\nsetInterval(() => {}, 1000);\n");
  const state = S.soakState();
  const run = S.driveOnce({}, process.env, S.trackDriver(state), [fake]);
  const t0 = Date.now();
  while (state.runIds.size === 0) { if (Date.now() - t0 > 10000) throw new Error('no run id while the driver runs'); await new Promise((r) => setTimeout(r, 20)); }
  assert.ok(Number.isInteger(state.current) && state.current > 1, 'the driver pid is set while it runs');
  const cleaned = []; const codes = [];
  const handler = S.makeSignalCleanup({ state, clean: async (ids) => { cleaned.push(ids); }, exit: (c) => codes.push(c), err: () => {}, pauseMs: 1 });
  const onInt = handler('SIGINT');
  await Promise.all([onInt(), onInt()]); // a second Ctrl-C while cleaning does nothing
  const d = await run;
  assert.equal(d.outcome, 'exit:SIGKILL', 'the driver was killed by the signal path');
  assert.deepEqual(cleaned, [['v-soak1'], ['v-soak1']], 'two passes (the second after a pause)');
  assert.deepEqual(codes, [130]);
  assert.equal(state.current, null, 'cleared when the driver exits');
  assert.deepEqual(d.info.filter((x) => x.port).map((x) => x.port), [41234]);
  const term = S.makeSignalCleanup({ state: S.soakState(), clean: async () => {}, exit: (c) => codes.push(c), err: () => {}, pauseMs: 1 });
  await term('SIGTERM')();
  assert.deepEqual(codes, [130, 143]);
});

// Review M-1: a probe that fails must read as a leftover (the iteration is dirty), never as zero leftovers.
test('leftover probes: a failed docker ps, docker volume ls, ps or late docker ps is counted, not read as clean', async (t) => {
  const fs = await import('node:fs'); const os = await import('node:os');
  const fh = fs.mkdtempSync(path.join(os.tmpdir(), 'soak-probe-'));
  t.after(() => fs.rmSync(fh, { recursive: true, force: true }));
  const w = { fh, clone: fh };
  const base = { w, ports: [], runIds: ['v-soak1'], before: { volumes: new Set(), ipcs: 0 }, VF: { survivorPids: () => ({ ok: true, pids: new Set() }) }, PROC: { portInUse: async () => false }, inspectLock: () => ({ state: 'absent' }) };
  const okRun = (cmd) => ({ status: 0, stdout: cmd === 'git' ? 'worktree /x\n' : '' });
  const clean = await S.inspectLeftovers({ ...base, docker: () => ({ code: 0, out: [], err: '' }), run: okRun });
  assert.deepEqual(Object.entries(clean).filter(([, v]) => v.length), [], 'all probes succeed and find nothing: clean');
  const bad = await S.inspectLeftovers({ ...base, docker: () => ({ code: 1, out: [], err: 'daemon gone' }), run: (cmd) => (cmd === '/bin/ps' ? { status: 1, stdout: '' } : okRun(cmd)) });
  assert.match(bad.containers.join(), /docker ps failed/);
  assert.equal(bad.volumes.filter((x) => /docker volume ls failed/.test(x)).length, 2, 'the labeled and the full volume list');
  assert.match(bad.docker_clients.join(), /ps failed/);
  const L = { containers: [] };
  S.lateContainers(L, () => ({ code: 1, out: [], err: 'x' }));
  assert.match(L.containers.join(), /late docker ps failed/);
  const L2 = { containers: ['abc123 v-soak1 Up'] };
  S.lateContainers(L2, () => ({ code: 0, out: ['abc123', 'def456'], err: '' }));
  assert.deepEqual(L2.containers, ['abc123 v-soak1 Up', 'def456 (appeared after the sweep)']);
});

// Final review m-1: the signal path raises a stop flag the main loop checks before each driver and each sweep, and its second
// cleanup pass re-reads the run ids and the live driver (one that appeared during the first pass is killed and cleaned too).
test('signal path m-1: stop flag set first; the second pass re-reads run ids and re-kills a new driver; finalize once; loop guard', async () => {
  const state = S.soakState();
  state.current = 4242; state.runIds.add('v-a');
  const killed = []; const cleaned = []; const order = [];
  const h = S.makeSignalCleanup({
    state, err: () => {}, pauseMs: 1,
    kill: (pid) => killed.push(pid),
    clean: async (ids) => {
      order.push(`clean ${state.stopping}`);
      cleaned.push(ids);
      if (cleaned.length === 1) { state.current = 4343; state.runIds.add('v-b'); } // the loop raced one more driver in
    },
    finalize: async () => order.push('finalize'),
    exit: (c) => order.push(`exit ${c}`),
  });
  await h('SIGINT')();
  assert.deepEqual(killed, [4242, 4343]);
  assert.deepEqual(cleaned, [['v-a'], ['v-a', 'v-b']]);
  assert.deepEqual(order, ['clean true', 'clean true', 'finalize', 'exit 130']);
  assert.equal(S.shouldContinue(state), false);
  assert.equal(S.shouldContinue(S.soakState()), true);
});
