#!/usr/bin/env node
// Crash soak for the Docker service lifecycle (phase 1c, Task 14, exit criterion 3). N verification runs (default 50) of the
// multi-service fixture (tests/fixtures/factory-apps/multi). Each run is a DRIVER child process that holds the real per-repo lock
// and calls the real verifyFeature with the factory's own verification seams (factory.mjs verifySeamsFor: real Docker, real
// sandbox, the lock's recordRunId); the driver is SIGKILLed at one named phase, in rotation. Then a FRESH driver child runs the
// factory's startup path (lock acquire with stale-lock takeover, dockerSweep, then the start sweep: orphan groups, work dirs, run
// temps), and this script checks that nothing remains: no factory.run container, no new volume, no listener on any run port
// (127.0.0.1 and ::1), no sandboxed process or docker client of the run, no work, run-temp or trash entry, one worktree, no lock or
// takeover file, no new SysV IPC entry, and a sweep that would let the next run start.
//
//   node infra-soak.mjs <fixture-dir> [--runs N] [--from K] [--out results.json]
//
// --from K starts the kill rotation at iteration K (1-based; for re-running one phase's slot while diagnosing).
// No model and no browser run: the scenarios are api scenarios run by the driver's own runner (apicheck.mjs).
// Phases (in rotation): provision, bootstrap, migrate (app.setup/app.migrate), snapshot, reset (template clone / redis restart),
// seed, start (process start), ready, scenario, stop (process stop), teardown (the final service removal and sweep). The kill
// point rotates too: `enter` (the driver blocks at the phase's entry and is killed there), `mid` (the phase proceeds and the kill
// lands while it runs), `exit` (the phase's effects exist and the driver is killed before it goes on); after three rounds the
// last occurrence of the phase in the run (for example the web process's stop of the last scenario run) is targeted instead of
// the first.
//
// How the kill is placed (no timing guesses): the driver's verification seams are wrapped (instrumentSeams); each wrapper reports
// "PHASE <name> <enter|exit> <n>" on fd 3 and, at the target, "KILL"; the parent SIGKILLs the driver's pid only (never its group:
// the sandboxed processes are in their own groups anyway, and docker clients the driver spawned stay alive, as after a real
// kill -9). No verify.mjs code is changed for this: the wrappers are ordinary seams.
//
// Safety: it only ever lists or removes containers and volumes labeled factory.run, and refuses to start while any factory.run
// container already exists (another factory or test run on this machine: its FACTORY_HOME locks are not visible here, so the
// startup sweep could not spare it). That check is made at start only: do not start a factory run or a gated Docker test while the
// soak runs, or its sweep removes their containers. It never names another container to docker. FACTORY_HOME is a private temp dir of at most
// 34 bytes; everything is removed in a finally, and on SIGINT/SIGTERM (the live driver is SIGKILLed first; the running
// iteration's run ids are known as the driver announces them). Needs Docker running, the fixture's images present
// locally (`deliver prepare`) and the macOS sandbox. Exit: 0 no leftover and every kill delivered, 1 a leftover or a kill not
// delivered (the summary says which), 2 usage error or a precondition refused.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseConfig, CONFIG_PATH } from './lib/config.mjs';
import { gitSafeOpts, gitEnv } from './lib/gitsafe.mjs';
import { LABEL, HOME_LABEL, homeTag } from './lib/services.mjs';

const SELF = fileURLToPath(import.meta.url);
const LIB = path.join(path.dirname(SELF), 'lib');

export const PHASES = Object.freeze(['provision', 'bootstrap', 'migrate', 'snapshot', 'reset', 'seed', 'start', 'ready', 'scenario', 'stop', 'teardown']);
export const POINTS = Object.freeze(['enter', 'mid', 'exit']);
// How often each phase happens in one verification of the soak's scenario set (2 api scenarios x 2 runs, processes api and web,
// services postgres and redis): the last occurrence is targeted from round 3 on.
export const MAX_OCC = Object.freeze({ provision: 1, bootstrap: 2, migrate: 1, snapshot: 1, reset: 8, seed: 4, start: 8, ready: 8, scenario: 4, stop: 8, teardown: 1 });
export const REPO_KEY = 'o__r';
const BASE_REF = 'refs/remotes/origin/main';
const VCH = `sha256:${'5'.repeat(64)}`;
const CANARY = 'fx-s0a1k2';
const MAX_FH_BYTES = 34; // the browser socket path budget (browser.mjs); kept here so the soak's home is the same shape
const CHILD_TIMEOUT_MS = 300_000;

// The kill target of iteration i (0-based): { phase, point, occ }.
export function killPlan(i) {
  const phase = PHASES[i % PHASES.length];
  const round = Math.floor(i / PHASES.length);
  const point = POINTS[round % POINTS.length];
  const occ = round < POINTS.length ? 1 : MAX_OCC[phase];
  return { phase, point, occ };
}

// The phase hook. emit(line) reports to the parent (synchronously: a blocked event loop must not hold it back); block() never
// returns in the real driver (it waits for the SIGKILL). wrap/wrapSync count each phase's occurrences.
export function makeHook({ target = null, emit, block }) {
  const counts = Object.fromEntries(PHASES.map((p) => [p, 0]));
  const hit = (phase, n, point) => target && target.phase === phase && target.occ === n && target.point === point;
  const enter = (phase) => {
    if (!Object.hasOwn(counts, phase)) throw new Error(`unknown phase ${phase}`);
    const n = ++counts[phase];
    emit(`PHASE ${phase} enter ${n}`);
    if (hit(phase, n, 'enter')) { emit(`KILL ${phase} enter ${n}`); block(); }
    if (hit(phase, n, 'mid')) emit(`KILL ${phase} mid ${n}`); // no block: the kill lands while the phase runs
    return n;
  };
  const leave = (phase, n) => {
    emit(`PHASE ${phase} exit ${n}`);
    if (hit(phase, n, 'exit')) { emit(`KILL ${phase} exit ${n}`); block(); }
  };
  const wrap = (phase, fn) => async (...a) => { const n = enter(phase); const r = await fn(...a); leave(phase, n); return r; };
  const wrapSync = (phase, fn) => (...a) => { const n = enter(phase); const r = fn(...a); leave(phase, n); return r; };
  return { wrap, wrapSync, counts };
}

// Service handles with their lifecycle methods wrapped. The originals are non-enumerable and non-configurable (services.mjs), so a
// Proxy cannot override them; the wrapper inherits everything else from the original (port, URLs, containerId, adminUrl: a redis
// restart updates the original's port, which the wrapper then reads through its prototype).
export function wrapHandles(svc, hook, info = () => {}) {
  const out = {};
  for (const name of ['postgres', 'redis']) {
    const h = svc?.[name];
    if (!h) continue;
    const m = { bootstrap: { value: hook.wrap('bootstrap', () => h.bootstrap()) } };
    if (name === 'postgres') {
      m.snapshotTemplate = { value: hook.wrap('snapshot', () => h.snapshotTemplate()) };
      m.cloneFromTemplate = { value: hook.wrap('reset', () => h.cloneFromTemplate()) };
      m.assertClean = { value: () => h.assertClean() };
    } else {
      m.restart = { value: hook.wrap('reset', async () => { await h.restart(); info({ port: h.port, service: name }); }) };
    }
    out[name] = Object.create(h, m);
  }
  Object.defineProperty(out, 'stop', { value: hook.wrap('teardown', () => svc.stop()), enumerable: false });
  return out;
}

// The verification seams with the phase hook around each lifecycle step. real: { provision, runSandboxed, startSandboxed,
// waitReady, runApiScenario, stopApp }. phaseArgv: { migrate, seed, setup } argv lists from the config (to name a sandboxed phase).
export function instrumentSeams(hook, real, { phaseArgv = {}, info = () => {} } = {}) {
  const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);
  const nameOf = (argv) => (same(argv, phaseArgv.seed) ? 'seed' : 'migrate'); // app.setup and app.migrate are one soak phase
  return {
    provision: hook.wrap('provision', async (specs, o) => {
      info({ runId: o.runId });
      const svc = await real.provision(specs, o);
      for (const n of ['postgres', 'redis']) if (svc?.[n]) info({ port: svc[n].port, service: n });
      return wrapHandles(svc, hook, info);
    }),
    runSandboxed: (argv, o) => hook.wrap(nameOf(argv), () => real.runSandboxed(argv, o))(),
    startSandboxed: hook.wrapSync('start', (argv, o) => { info({ port: Number(o?.env?.PORT) }); const h = real.startSandboxed(argv, o); info({ pgid: h?.pgid }); return h; }),
    waitReady: hook.wrap('ready', (...a) => real.waitReady(...a)),
    runApiScenario: hook.wrap('scenario', (...a) => real.runApiScenario(...a)),
    stopApp: hook.wrap('stop', (...a) => real.stopApp(...a)),
  };
}

// ---- scenarios (the multi fixture's api: tenant isolation through RLS, a Redis counter) --------------------------------------------
const T = (tenant) => ({ 'x-tenant': tenant });
export const SCENARIOS = Object.freeze({
  feature: 'FEATURE-1', criteria_hash: VCH, canary: CANARY,
  scenarios: [
    { id: 'S-1', covers: ['AC-1'], kind: 'api',
      setup: [{ method: 'POST', path: '/api/notes', headers: T('globex'), body: { body: 'globex second plan' } }],
      request: { method: 'GET', path: '/api/notes', headers: T('acme') },
      assert: [{ status: 200 }, { json_path: '$.tenant', equals: 'acme' }, { json_path: '$.notes[*].body', not_contains: 'globex' }] },
    { id: 'S-2', covers: ['AC-2'], kind: 'api',
      setup: [{ method: 'POST', path: '/api/counter/visits', headers: T('acme') }, { method: 'POST', path: '/api/counter/visits', headers: T('globex') }],
      request: { method: 'POST', path: '/api/counter/visits', headers: T('acme') },
      assert: [{ status: 200 }, { json_path: '$.value', equals: 2 }] },
  ],
});

// ---- arguments ------------------------------------------------------------------------------------------------------------------------
export class UsageError extends Error {}
const HELP = 'usage: infra-soak.mjs <fixture-dir> [--runs N] [--from K] [--out results.json]\nreal Docker and sandbox; no model, no browser; only factory.run-labeled containers are touched';
export function parseArgs(argv) {
  const out = { dir: null, runs: 50, out: null, from: 1 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') throw new UsageError('help');
    else if (a === '--runs') {
      const v = argv[++i];
      if (!/^\d+$/.test(v ?? '') || Number(v) < 1 || Number(v) > 500) throw new UsageError('--runs needs an integer from 1 to 500');
      out.runs = Number(v);
    } else if (a === '--from') {
      const v = argv[++i];
      if (!/^\d+$/.test(v ?? '') || Number(v) < 1 || Number(v) > 500) throw new UsageError('--from needs an integer from 1 to 500');
      out.from = Number(v);
    } else if (a === '--out') {
      const v = argv[++i];
      if (!v || v.startsWith('-')) throw new UsageError('--out needs a file path');
      out.out = v;
    } else if (a.startsWith('-')) throw new UsageError(`unknown flag ${a}`);
    else if (out.dir === null) out.dir = a;
    else throw new UsageError('only one fixture directory is allowed');
  }
  if (!out.dir) throw new UsageError(HELP);
  return out;
}

// ---- leftover classes and the summary -------------------------------------------------------------------------------------------------
export const CLASSES = Object.freeze(['containers', 'volumes', 'listeners', 'processes', 'docker_clients', 'workdirs', 'lock', 'ipcs', 'sweep_refusal']);
// rows: [{ i, phase, point, occ, delivered, leftovers: { class: [details] }, ... }] -> { iterations, delivered, leftovers: { class: n },
// coverage: { phase: { enter, mid, exit } }, clean }
export function summarize(rows) {
  const leftovers = Object.fromEntries(CLASSES.map((c) => [c, 0]));
  const coverage = Object.fromEntries(PHASES.map((p) => [p, Object.fromEntries(POINTS.map((x) => [x, 0]))]));
  let delivered = 0; let dirty = 0;
  for (const r of rows) {
    if (r.delivered) { delivered++; coverage[r.phase][r.point]++; }
    let any = false;
    for (const c of CLASSES) if (r.leftovers?.[c]?.length) { leftovers[c]++; any = true; }
    if (any) dirty++;
  }
  return { iterations: rows.length, delivered, dirty, leftovers, coverage, clean: rows.length > 0 && dirty === 0 && delivered === rows.length };
}

export function formatRow(r) {
  const cls = CLASSES.filter((c) => r.leftovers?.[c]?.length).join(',') || '-';
  return `${String(r.i + 1).padStart(3)}  ${r.phase.padEnd(9)} ${r.point.padEnd(5)} ${String(r.occ).padStart(2)}  ${(r.delivered ? 'killed' : r.outcome ?? 'NOT').padEnd(10)} ${String(r.swept ?? '-').padStart(5)}  ${String(Math.round((r.ms ?? 0) / 100) / 10).padStart(6)}  ${cls}`;
}
export const HEADER = '  #  phase     point occ  driver     swept  sec     leftovers';

// ---- shared helpers (driver, sweep and parent) ------------------------------------------------------------------------------------
const dockerEnv = () => ({ ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}` });
const dockerSync = (...a) => { const r = spawnSync('docker', a, { encoding: 'utf8', timeout: 60000, env: dockerEnv() }); return { code: r.status, out: (r.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean), err: r.stderr || '' }; };
const readConfig = (dir) => {
  const raw = JSON.parse(fs.readFileSync(path.join(dir, CONFIG_PATH), 'utf8'));
  const { config, errors } = parseConfig(raw);
  if (errors.length) throw new UsageError(`fixture config is invalid: ${errors.join('; ')}`);
  return config;
};

// ---- child: the driver that is killed ---------------------------------------------------------------------------------------------
async function runDriver(spec) {
  const emit = (line) => { try { fs.writeSync(3, `${line}\n`); } catch { /* parent gone */ } };
  const block = () => { const a = new Int32Array(new SharedArrayBuffer(4)); for (;;) Atomics.wait(a, 0, 0, 1000); };
  const info = (o) => emit(`INFO ${JSON.stringify(o)}`);
  const [{ acquire }, VF, SB, PROC, API, SVC, F] = await Promise.all(['lock.mjs', 'verify.mjs', 'sandbox.mjs', 'proc.mjs', 'apicheck.mjs', 'services.mjs'].map((f) => import(path.join(LIB, f))).concat(import(path.join(path.dirname(SELF), 'factory.mjs'))));
  const config = readConfig(spec.fixture);
  const lock = acquire(REPO_KEY, { home: spec.fh });
  const hook = makeHook({ target: spec.target, emit, block });
  const given = instrumentSeams(hook, { provision: SVC.provisionServices, runSandboxed: SB.runSandboxed, startSandboxed: SB.startSandboxed, waitReady: PROC.waitReady, runApiScenario: API.runApiScenario, stopApp: PROC.stopApp },
    { phaseArgv: { migrate: config.app.migrate?.argv, seed: config.app.seed?.argv, setup: config.app.setup }, info });
  // The factory's own seams for an api set (docker, the lock's recordRunId, run temps), with the wrapped steps on top.
  const seams = F.verifySeamsFor({ deps: { verifySeams: given }, lock });
  const git = (...a) => gitSafeOpts(spec.clone, a);
  const r = await VF.verifyFeature({ repoKey: REPO_KEY, id: spec.feature, sha: spec.sha, baseRef: BASE_REF, config, scenarios: { ...SCENARIOS, feature: spec.feature }, criteriaHash: VCH, git }, seams);
  emit(`DONE ${r.verdict}`);
  lock.release();
}

// ---- child: a fresh driver's startup (what `factory run` does after prepare: dockerSweep, then the start sweep) -------------------
async function runSweep(spec) {
  const [{ acquire }, F] = await Promise.all([import(path.join(LIB, 'lock.mjs')), import(path.join(path.dirname(SELF), 'factory.mjs'))]);
  const config = readConfig(spec.fixture);
  const lock = acquire(REPO_KEY, { home: spec.fh });
  const orphans = lock.orphans();
  const out = [];
  const ctx = { fh: spec.fh, key: REPO_KEY, lock, deps: {}, policy: config, out: (l) => out.push(String(l)), git: (...a) => gitSafeOpts(spec.clone, a) };
  try {
    await F.dockerSweep(ctx);
    F.sweep(ctx);
  } finally { lock.release(); }
  process.stdout.write(`${JSON.stringify({ orphans: orphans.length, orphansAlive: ctx.orphansAlive, leftovers: ctx.leftovers, out })}\n`);
}

// ---- parent -------------------------------------------------------------------------------------------------------------------------
function makeWorld(fixture) {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/fxs-'));
  const fh = path.join(root, 'h');
  fs.mkdirSync(fh, { mode: 0o700 });
  if (Buffer.byteLength(fh) > MAX_FH_BYTES) throw new UsageError(`FACTORY_HOME ${fh} is longer than ${MAX_FH_BYTES} bytes`);
  const clone = path.join(root, 'c');
  fs.mkdirSync(clone);
  const g = (...a) => { const r = spawnSync('git', a, { cwd: clone, encoding: 'utf8', env: gitEnv() }); if (r.status !== 0) throw new Error(`git ${a[0]}: ${r.stderr}`); return r.stdout.trim(); };
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 'soak@example.invalid'); g('config', 'user.name', 'soak');
  fs.cpSync(fixture, clone, { recursive: true });
  g('add', '-A'); g('commit', '-q', '-m', 'base: fixture'); g('update-ref', BASE_REF, 'HEAD');
  g('checkout', '-q', '-b', 'good');
  fs.appendFileSync(path.join(clone, 'README.md'), 'feature: soak\n');
  g('add', '-A'); g('commit', '-q', '-m', 'good'); const sha = g('rev-parse', 'HEAD');
  g('checkout', '-q', 'main');
  return { root, fh, clone, sha };
}

const ipcsCount = (run = spawnSync) => { const r = run('/usr/bin/ipcs', ['-a'], { encoding: 'utf8' }); return (r.stdout || '').split('\n').filter((l) => /^[mqs]\s/.test(l)).length; };
const lsDir = (d) => { try { return fs.readdirSync(d); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };

// What the signal path must know while an iteration runs: the live driver's pid, every run id it has announced so far, and the
// stop flag the main loop checks before it starts a driver or a sweep.
export const soakState = () => ({ current: null, runIds: new Set(), stopping: false });
export const shouldContinue = (state) => !state.stopping;
// driveOnce hooks that keep a soakState current: the pid from the spawn (cleared at exit), each run id as its INFO line arrives.
export const trackDriver = (state) => ({
  onStart: (pid) => { state.current = pid; },
  onExit: () => { state.current = null; },
  onRunId: (id) => { state.runIds.add(id); },
});
// SIGINT / SIGTERM: raise the stop flag (the loop starts no new driver or sweep), SIGKILL the live driver (otherwise it keeps
// creating containers, or spins in its kill-point block, against a FACTORY_HOME that is being removed) and clean every run id seen
// so far, the running iteration's included. Then, after a pause (a docker client the killed driver had in flight may still create
// a container, and the loop may have raced one more driver in), a second pass that re-reads the live driver and the run ids. Then
// finalize (remove the soak's home). Runs once (a second Ctrl-C while cleaning is ignored); exits 130 (SIGINT) or 143 (SIGTERM).
export function makeSignalCleanup({ state, clean, finalize = async () => {}, pauseMs = 1500, exit = (c) => process.exit(c), kill = (pid, sg) => process.kill(pid, sg), err = (m) => process.stderr.write(m) }) {
  let busy = false;
  const pass = async () => {
    if (state.current) { try { kill(state.current, 'SIGKILL'); } catch { /* gone */ } }
    try { await clean([...state.runIds]); } catch (e) { err(`infra-soak: cleanup: ${e.message}\n`); }
  };
  return (sg) => async () => {
    if (busy) return;
    busy = true;
    state.stopping = true;
    err(`infra-soak: ${sg}: cleaning up\n`);
    await pass();
    await new Promise((r) => setTimeout(r, pauseMs));
    await pass();
    try { await finalize(); } catch (e) { err(`infra-soak: cleanup: ${e.message}\n`); }
    exit(sg === 'SIGTERM' ? 143 : 130);
  };
}

// Runs one driver with its kill target; resolves { delivered, outcome, trace, info, stderr, ms }. hooks: onStart(pid), onRunId(id)
// (as each INFO line arrives), onExit. argv: the child's arguments (tests give a fake driver).
export function driveOnce(spec, env, hooks = {}, argv = [SELF, '--child-driver', JSON.stringify(spec)]) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, argv, { env, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
    hooks.onStart?.(child.pid);
    const trace = []; const info = []; let killedAt = null; let done = null; let buf = ''; let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    child.stdout.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    child.stdio[3].on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line.startsWith('INFO ')) {
          let x = null;
          try { x = JSON.parse(line.slice(5)); } catch { /* ignore */ }
          if (x) { info.push(x); if (typeof x.runId === 'string') hooks.onRunId?.(x.runId); }
        } else if (line.startsWith('KILL ')) {
          if (killedAt === null) { killedAt = line.slice(5); try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } }
        } else if (line.startsWith('DONE ')) done = line.slice(5);
        else trace.push(line);
      }
    });
    const timer = setTimeout(() => { if (killedAt === null) { killedAt = 'timeout'; try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } } }, CHILD_TIMEOUT_MS);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      hooks.onExit?.();
      const delivered = killedAt !== null && killedAt !== 'timeout' && signal === 'SIGKILL';
      const outcome = delivered ? 'killed' : killedAt === 'timeout' ? 'timeout' : done ? `done:${done}` : `exit:${code ?? signal}`;
      resolve({ delivered, outcome, killedAt, trace, info, stderr, ms: Date.now() - t0, pid: child.pid });
    });
  });
}

function sweepOnce(spec, env) {
  const r = spawnSync(process.execPath, [SELF, '--child-sweep', JSON.stringify(spec)], { env, encoding: 'utf8', timeout: 180_000 });
  try { return { ok: r.status === 0, ...JSON.parse((r.stdout || '').trim().split('\n').pop()) }; } catch { return { ok: false, error: `${r.status} ${(r.stderr || '').slice(-800)}` }; }
}

// Everything that must not be there after the sweep, by class; each class a list of short details (empty: clean). A probe that
// fails (docker ps, docker volume ls, ps, the survivor scan) is itself a detail in its class: never read as zero leftovers.
// docker / run: injectable (tests).
export async function inspectLeftovers({ w, ports, runIds, before, VF, PROC, inspectLock, docker = dockerSync, run = spawnSync }) {
  const dockerSync = docker; const spawnSync = run;
  const L = Object.fromEntries(CLASSES.map((c) => [c, []]));
  const labeled = dockerSync('ps', '-a', '--filter', `label=${LABEL}`, '--format', `{{.ID}} {{.Label "${LABEL}"}} {{.Status}}`);
  if (labeled.code !== 0) L.containers.push(`docker ps failed: ${labeled.err.slice(0, 200)}`); else L.containers.push(...labeled.out);
  const vl = dockerSync('volume', 'ls', '-q', '--filter', `label=${LABEL}`);
  if (vl.code !== 0) L.volumes.push(`docker volume ls failed (labeled): ${vl.err.slice(0, 200)}`); else L.volumes.push(...vl.out);
  const all = dockerSync('volume', 'ls', '-q');
  if (all.code !== 0) L.volumes.push(`docker volume ls failed (all): ${all.err.slice(0, 200)}`);
  else for (const v of all.out) if (!before.volumes.has(v)) L.volumes.push(`new volume ${v}`);
  for (const port of ports) {
    for (const host of ['127.0.0.1', '::1']) if (await PROC.portInUse(port, host)) L.listeners.push(`${host}:${port}`);
    const l = spawnSync('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'], { encoding: 'utf8' });
    const who = (l.stdout || '').split('\n').filter((x) => x.startsWith('c') || x.startsWith('p')).join(' ');
    if (who) L.listeners.push(`port ${port} held by ${who}`);
  }
  const markers = [path.join(w.fh, 'work'), path.join(w.fh, 'tmp'), path.join(w.fh, 'trash')];
  const sv = VF.survivorPids(markers, { sandbox: markers });
  if (!sv.ok) L.processes.push('survivor scan failed (ps or lsof)');
  for (const pid of sv.pids) if (pid !== process.pid) L.processes.push(`pid ${pid}`);
  // docker clients the killed driver spawned (e.g. a `docker run --label factory.run=<id>` still in flight)
  const ps = spawnSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' });
  if (ps.status !== 0) L.docker_clients.push('ps failed: docker clients not checked');
  else for (const line of (ps.stdout || '').split('\n')) if (runIds.some((id) => line.includes(id)) && !line.includes('--child-')) L.docker_clients.push(line.trim().slice(0, 160));
  for (const d of ['work/o__r', 'tmp', 'trash']) for (const n of lsDir(path.join(w.fh, d))) L.workdirs.push(`${d}/${n}`);
  const wl = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd: w.clone, encoding: 'utf8', env: gitEnv() });
  const wts = (wl.stdout || '').split('\n').filter((x) => x.startsWith('worktree ')).length;
  if (wts !== 1) L.workdirs.push(`${wts} worktrees registered`);
  for (const n of lsDir(path.join(w.fh, 'locks'))) L.lock.push(`locks/${n}`);
  const st = inspectLock(REPO_KEY, { home: w.fh });
  if (st.state !== 'absent') L.lock.push(`lock state ${st.state}`);
  const ip = ipcsCount(run);
  if (ip > before.ipcs) L.ipcs.push(`${ip - before.ipcs} new SysV IPC entries`);
  return L;
}

// After the pause: any factory.run container not already listed is a leftover that appeared after the sweep; a failed docker ps is one.
export function lateContainers(leftovers, docker = dockerSync) {
  const r = docker('ps', '-aq', '--filter', `label=${LABEL}`);
  if (r.code !== 0) { leftovers.containers.push(`late docker ps failed: ${r.err.slice(0, 200)}`); return; }
  for (const c of r.out) if (!leftovers.containers.some((x) => x.startsWith(c))) leftovers.containers.push(`${c} (appeared after the sweep)`);
}

// Removes whatever an iteration left (only this soak's objects); returns what it had to do.
async function forceClean({ w, runIds, VF }) {
  const did = [];
  const markers = [path.join(w.fh, 'work'), path.join(w.fh, 'tmp'), path.join(w.fh, 'trash')];
  for (let k = 0; k < 3; k++) {
    const sv = VF.survivorPids(markers, { sandbox: markers });
    const pids = [...sv.pids].filter((p) => p !== process.pid);
    if (!pids.length) break;
    for (const p of pids) { try { process.kill(p, 'SIGKILL'); did.push(`killed pid ${p}`); } catch { /* gone */ } }
    await new Promise((r) => setTimeout(r, 300));
  }
  const ps = spawnSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' });
  for (const line of (ps.stdout || '').split('\n')) {
    if (!runIds.some((id) => line.includes(id)) || line.includes('--child-')) continue;
    const pid = Number(line.trim().split(/\s+/)[0]);
    if (pid > 1 && pid !== process.pid) { try { process.kill(pid, 'SIGKILL'); did.push(`killed docker client ${pid}`); } catch { /* gone */ } }
  }
  // I-4: only this soak's own containers: its run ids AND its FACTORY_HOME's tag (never a real factory run's or another test's)
  const mine = `label=${HOME_LABEL}=${homeTag(w.fh)}`;
  for (const id of runIds) {
    for (const c of dockerSync('ps', '-aq', '--filter', `label=${LABEL}=${id}`, '--filter', mine).out) { dockerSync('rm', '-f', '-v', c); did.push(`removed container ${c}`); }
  }
  for (const d of ['work/o__r', 'tmp', 'trash']) for (const n of lsDir(path.join(w.fh, d))) { fs.rmSync(path.join(w.fh, d, n), { recursive: true, force: true }); did.push(`removed ${d}/${n}`); }
  spawnSync('git', ['worktree', 'prune'], { cwd: w.clone, env: gitEnv() });
  for (const n of lsDir(path.join(w.fh, 'locks'))) { fs.rmSync(path.join(w.fh, 'locks', n), { force: true }); did.push(`removed locks/${n}`); }
  return did;
}

export async function main(argv, { log = (m) => process.stdout.write(m), err = (m) => process.stderr.write(m) } = {}) {
  let args;
  try { args = parseArgs(argv); } catch (e) { if (e.message === 'help') { log(`${HELP}\n`); return 0; } err(`${e.message}\n`); return 2; }
  const fixture = path.resolve(args.dir);
  let config;
  try { config = readConfig(fixture); } catch (e) { err(`fixture not usable: ${e.message}\n`); return 2; }
  if (!config.app?.services || !Array.isArray(config.app?.processes)) { err('fixture needs app.services and app.processes\n'); return 2; }
  const [VF, PROC, SB, { inspect: inspectLock }] = await Promise.all(['verify.mjs', 'proc.mjs', 'sandbox.mjs', 'lock.mjs'].map((f) => import(path.join(LIB, f))));
  const sb = SB.sandboxAvailable();
  if (!sb?.ok) { err(`the macOS sandbox is not available here (${sb?.reason}); refusing\n`); return 2; }
  if (dockerSync('version', '--format', '{{.Server.Version}}').code !== 0) { err('Docker is not reachable; start Docker and run again\n'); return 2; }
  for (const s of Object.values(config.app.services)) if (dockerSync('image', 'inspect', '--format', '{{.Id}}', s.image).code !== 0) { err(`image ${s.image} is not present locally (run deliver prepare); refusing\n`); return 2; }
  const pre = dockerSync('ps', '-aq', '--filter', `label=${LABEL}`);
  if (pre.code !== 0 || pre.out.length) { err(`refusing: ${pre.out.length} container(s) labeled ${LABEL} already exist (another factory or test run?); the startup sweep would remove them\n`); return 2; }

  const w = makeWorld(fixture);
  const env = { ...dockerEnv(), FACTORY_HOME: w.fh };
  const vols = dockerSync('volume', 'ls', '-q');
  if (vols.code !== 0) { fs.rmSync(w.root, { recursive: true, force: true }); err(`docker volume ls failed: ${vols.err.slice(0, 200)}; refusing\n`); return 2; }
  const before = { volumes: new Set(vols.out), ipcs: ipcsCount() };
  const rows = [];
  const state = soakState(); // every run id announced so far (all iterations) and the live driver's pid
  const onSignal = makeSignalCleanup({
    state, err,
    clean: async (ids) => { await forceClean({ w, runIds: ids, VF }); },
    finalize: async () => { fs.rmSync(w.root, { recursive: true, force: true }); },
  });
  const handlers = ['SIGINT', 'SIGTERM'].map((sg) => [sg, onSignal(sg)]);
  for (const [sg, h] of handlers) process.on(sg, h);
  log(`infra-soak: ${args.runs} runs, FACTORY_HOME ${w.fh} (${Buffer.byteLength(w.fh)} bytes)\n${HEADER}\n`);
  try {
    for (let i = args.from - 1; i < args.from - 1 + args.runs; i++) {
      if (!shouldContinue(state)) break; // a signal: the cleanup owns the home now
      const target = killPlan(i);
      const spec = { fixture, fh: w.fh, clone: w.clone, sha: w.sha, feature: `FEATURE-${i + 1}`, target };
      const d = await driveOnce(spec, env, trackDriver(state));
      const runIds = d.info.filter((x) => x.runId).map((x) => x.runId);
      const ports = [...new Set(d.info.filter((x) => Number.isInteger(x.port) && x.port > 0).map((x) => x.port))];
      if (!shouldContinue(state)) break;
      const sw = sweepOnce({ fixture, fh: w.fh, clone: w.clone }, env);
      const leftovers = await inspectLeftovers({ w, ports, runIds, before, VF, PROC, inspectLock });
      if (!sw.ok) leftovers.sweep_refusal.push(`sweep failed: ${sw.error}`);
      else if (sw.orphansAlive > 0 || sw.leftovers > 0) leftovers.sweep_refusal.push(`next run would refuse: ${sw.orphansAlive} orphan group(s), ${sw.leftovers} leftover dir(s)`);
      // late: a docker client of the dead driver may still create a container after the sweep
      await new Promise((r) => setTimeout(r, 1500));
      lateContainers(leftovers, dockerSync);
      const dirty = CLASSES.some((c) => leftovers[c].length);
      const cleaned = dirty ? await forceClean({ w, runIds, VF }) : [];
      const swept = sw.out?.find((l) => /removed \d+ leftover/.test(l))?.match(/removed (\d+)/)?.[1] ?? '0';
      const row = { i, ...target, delivered: d.delivered, outcome: d.outcome, killedAt: d.killedAt, ms: d.ms, runIds, ports, swept: Number(swept), sweep: sw, leftovers: Object.fromEntries(Object.entries(leftovers).filter(([, v]) => v.length)), cleaned, lastPhase: d.trace.at(-1) ?? null, ...(d.delivered ? {} : { stderr: d.stderr.slice(-1500) }) };
      rows.push(row);
      log(`${formatRow(row)}\n`);
      if (dirty) log(`     leftovers: ${JSON.stringify(row.leftovers).slice(0, 1200)}\n     force-cleaned: ${cleaned.join('; ').slice(0, 600)}\n`);
      if (!d.delivered) log(`     kill not delivered (${d.outcome}); last phase ${row.lastPhase}; stderr: ${d.stderr.slice(-600)}\n`);
    }
  } finally {
    for (const [sg, h] of handlers) process.off(sg, h);
    try { await forceClean({ w, runIds: [...state.runIds], VF }); } catch (e) { err(`final cleanup: ${e.message}\n`); }
    fs.rmSync(w.root, { recursive: true, force: true });
  }
  const s = summarize(rows);
  log(`\nsummary: ${s.iterations} iterations, ${s.delivered} kills delivered, ${s.dirty} with leftovers\n`);
  log(`leftovers by class (iterations): ${CLASSES.map((c) => `${c} ${s.leftovers[c]}`).join(', ')}\n`);
  log(`kill coverage (enter/mid/exit): ${PHASES.map((p) => `${p} ${POINTS.map((x) => s.coverage[p][x]).join('/')}`).join(', ')}\n`);
  if (args.out) fs.writeFileSync(args.out, `${JSON.stringify({ summary: s, rows }, null, 2)}\n`);
  if (!shouldContinue(state)) { log('result: INTERRUPTED (the signal cleanup removes this soak\'s objects)\n'); return 1; }
  log(s.clean ? 'result: CLEAN (0 leftovers)\n' : 'result: LEFTOVERS OR UNDELIVERED KILLS (see above)\n');
  return s.clean ? 0 : 1;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === SELF) {
  const [mode, json] = process.argv.slice(2);
  if (mode === '--child-driver') await runDriver(JSON.parse(json));
  else if (mode === '--child-sweep') await runSweep(JSON.parse(json));
  else process.exitCode = await main(process.argv.slice(2));
}
