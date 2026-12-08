// Phase 1c Task 13: end to end verifyFeature on the multi-service fixture (tests/fixtures/factory-apps/multi) with REAL Docker
// (postgres:17 and redis:7 by digest, present locally) and the REAL macOS sandbox. Skipped unless FACTORY_TEST_DOCKER=1:
//   FACTORY_TEST_DOCKER=1 node --test tests/validation/infra-fixture.test.mjs
// No model runs: the api scenarios are run by the driver's own runner (apicheck.mjs) and the ui scenario by a scripted evaluator
// passed through the runUiScenario seam (the seam infra-ui.test.mjs uses). The scripted evaluator does what the page does in a
// browser (load the entry page, read the api URL from it, CORS preflight and fetch from the page's origin) with node's fetch; no
// browser is started, so `factory browser --check` (a person's step) is not needed.
// Every container this file causes is labeled factory.run=<a run id recorded through recordRunId>; only those are ever looked at.
// FACTORY_HOME is kept short (<= 34 bytes: the browser socket path budget, browser.mjs).
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { REPO } from './helpers.mjs';
import { createFakeDocker } from '../fixtures/fake-docker.mjs';

const LIB = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib');
const VF = await import(path.join(LIB, 'verify.mjs'));
const GS = await import(path.join(LIB, 'gitsafe.mjs'));
const CFG = await import(path.join(LIB, 'config.mjs'));
const SB = await import(path.join(LIB, 'sandbox.mjs'));
const PROC = await import(path.join(LIB, 'proc.mjs'));
const VD = await import(path.join(LIB, 'verdict.mjs'));
const SV = await import(path.join(LIB, 'services.mjs'));

const ON = process.env.FACTORY_TEST_DOCKER === '1';
const AVAIL = ON ? SB.sandboxAvailable() : { ok: false };
const SKIP = !ON ? 'set FACTORY_TEST_DOCKER=1 to run the real-Docker fixture tests' : AVAIL.ok ? false : `real sandbox unavailable here (${AVAIL.reason})`;

const FIXTURE = path.join(REPO, 'tests', 'fixtures', 'factory-apps', 'multi');
const VCH = `sha256:${'5'.repeat(64)}`;
const CANARY = 'fx-d4e5f6';
const BASE_ENV = { PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}`, HOME: process.env.HOME };
const rawGit = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8', env: GS.gitEnv() });
const docker = (...a) => { const r = spawnSync('docker', a, { encoding: 'utf8', timeout: 30000, env: BASE_ENV }); assert.equal(r.status, 0, `docker ${a.join(' ')}: ${r.stderr}`); return r.stdout.split('\n').map((l) => l.trim()).filter(Boolean); };
const labeledAll = () => docker('ps', '-aq', '--filter', 'label=factory.run');
const labeledRun = (id) => docker('ps', '-aq', '--filter', `label=factory.run=${id}`);
const volumes = () => new Set(docker('volume', 'ls', '-q'));
// The same commands as an async seam ({ code, stdout, stderr }), so the cleanup helper can run against the fake docker too.
const dockerSeam = async (argv) => { const r = spawnSync('docker', argv, { encoding: 'utf8', timeout: 60000, env: BASE_ENV }); return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' }; };
const ipcsCount = () => { const r = spawnSync('/usr/bin/ipcs', ['-a'], { encoding: 'utf8' }); return (r.stdout || '').split('\n').filter((l) => /^[mqs]\s/.test(l)).length; };

// ---- scenarios -----------------------------------------------------------------------------------------------------------------
const T = (tenant) => ({ 'x-tenant': tenant });
const S1 = { id: 'S-1', covers: ['AC-1'], kind: 'api',
  setup: [{ method: 'POST', path: '/api/notes', headers: T('globex'), body: { body: 'globex second plan' } }],
  request: { method: 'GET', path: '/api/notes', headers: T('acme') },
  assert: [{ status: 200 }, { json_path: '$.tenant', equals: 'acme' }, { json_path: '$.notes[*]', count: 2 }, { json_path: '$.notes[*].body', not_contains: 'globex' }] };
const S2 = { id: 'S-2', covers: ['AC-2'], kind: 'api',
  setup: [{ method: 'POST', path: '/api/notes', headers: T('acme'), body: { body: 'acme fresh note' } }],
  request: { method: 'GET', path: '/api/notes', headers: T('globex') },
  assert: [{ status: 200 }, { json_path: '$.notes[*]', count: 1 }, { json_path: '$.notes[0].body', equals: 'globex private plan' }] };
const S3 = { id: 'S-3', covers: ['AC-3'], kind: 'api',
  setup: [{ method: 'POST', path: '/api/counter/visits', headers: T('acme') }, { method: 'POST', path: '/api/counter/visits', headers: T('acme') }, { method: 'POST', path: '/api/counter/visits', headers: T('globex') }],
  request: { method: 'POST', path: '/api/counter/visits', headers: T('acme') },
  assert: [{ status: 200 }, { json_path: '$.value', equals: 3 }] };
const U1 = { id: 'S-4', covers: ['AC-4'], kind: 'ui', steps: ['Open the notes page'], expect: ['The page lists the acme notes and no globex note', 'A page-view count is shown'] };
const doc = (list) => ({ feature: 'FEATURE-001', criteria_hash: VCH, canary: CANARY, scenarios: list });

// The scripted evaluator (runUiScenario seam): what a browser does with the entry page, without a browser and without a model.
// It records the context it got so the test can check the browser's reach (entry + api only, never a service port).
function scriptedEvaluator(seen) {
  return async (sc, ctx) => {
    seen.push({ id: sc.id, origin: ctx.origin, startUrl: ctx.startUrl, connectPorts: [...(ctx.connectPorts ?? [])], allowedOrigins: [...(ctx.allowedOrigins ?? [])] });
    const fail = (family) => ({ status: 'fail', family });
    let html;
    try { const r = await fetch(ctx.startUrl, { redirect: 'manual' }); if (r.status !== 200) return fail('navigate'); html = await r.text(); } catch { return { status: 'blocked', family: 'navigate' }; }
    const api = /data-api="([^"]+)"/.exec(html)?.[1];
    if (!api || !ctx.allowedOrigins.includes(new URL(api).origin)) return fail('navigate'); // the browser could not reach it
    const origin = ctx.origin;
    // CORS preflight (x-tenant is not a simple header), then the page's two calls, each from the page's origin
    const pre = await fetch(`${api}/api/notes`, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'x-tenant' } });
    if (pre.headers.get('access-control-allow-origin') !== origin || !/x-tenant/.test(pre.headers.get('access-control-allow-headers') ?? '')) return fail('error');
    const notes = await fetch(`${api}/api/notes`, { headers: { origin, 'x-tenant': 'acme' } });
    if (notes.headers.get('access-control-allow-origin') !== origin) return fail('error');
    const bodies = (await notes.json()).notes.map((n) => n.body);
    if (!bodies.includes('acme welcome note') || !bodies.includes('acme roadmap note') || bodies.some((b) => b.includes('globex'))) return fail('content');
    const views = await fetch(`${api}/api/counter/page-views`, { method: 'POST', headers: { origin, 'x-tenant': 'acme' } });
    if (views.headers.get('access-control-allow-origin') !== origin || !Number.isInteger((await views.json()).value)) return fail('content');
    if (!html.includes("'/api/notes'") || !html.includes('id="notes"')) return fail('content');
    return { status: 'pass' };
  };
}

// ---- world: FACTORY_HOME and a factory clone with the fixture on the base, plus feature commits --------------------------------
const VARIANTS = {
  good: (d) => fs.appendFileSync(path.join(d, 'README.md'), 'feature: notes page\n'),
  // migration defect: the RLS block is gone (a tenant data leak through a missing policy)
  'bad-rls': (d) => {
    const f = path.join(d, 'migrate.mjs'); const src = fs.readFileSync(f, 'utf8');
    const out = src.replace(/ {2}\/\/ rls:begin[\s\S]*?\/\/ rls:end\n/, '');
    assert.notEqual(out, src, 'the rls block was removed'); fs.writeFileSync(f, out);
  },
  // the api listens on a hardcoded port instead of $PORT
  'bad-port': (d, o) => {
    const f = path.join(d, 'api.mjs'); const src = fs.readFileSync(f, 'utf8');
    const out = src.replace('const PORT = Number(process.env.PORT);', `const PORT = ${o.badPort};`);
    assert.notEqual(out, src); fs.writeFileSync(f, out);
  },
};

function world(t, { badPort = 3999 } = {}) {
  // /private/tmp/fxr-XXXXXX/h: 25 bytes once canonical
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/fxr-'));
  const fh = path.join(root, 'h'); fs.mkdirSync(fh, { mode: 0o700 });
  assert.ok(Buffer.byteLength(fh) <= 34, fh);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prev = process.env.FACTORY_HOME; process.env.FACTORY_HOME = fh;
  t.after(() => { if (prev === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = prev; });
  const clone = path.join(root, 'c'); fs.mkdirSync(clone);
  const g = (...a) => { const r = rawGit(clone, ...a); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@x'); g('config', 'user.name', 't');
  fs.cpSync(FIXTURE, clone, { recursive: true });
  g('add', '-A'); g('commit', '-q', '-m', 'base: fixture'); g('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const shas = {};
  for (const [name, edit] of Object.entries(VARIANTS)) {
    g('checkout', '-q', '-b', name, 'main'); edit(clone, { badPort }); g('add', '-A'); g('commit', '-q', '-m', name); shas[name] = g('rev-parse', 'HEAD');
  }
  g('checkout', '-q', 'main');
  const raw = JSON.parse(fs.readFileSync(path.join(FIXTURE, '.product', 'delivery.json'), 'utf8'));
  const { config, errors } = CFG.parseConfig(raw);
  assert.deepEqual(errors, []);
  const git = (...a) => GS.gitSafeOpts(clone, a);
  const worktrees = () => rawGit(clone, 'worktree', 'list', '--porcelain').stdout.split('\n').filter((l) => l.startsWith('worktree ')).length;
  const args = (variant, scenarios) => ({ repoKey: 'o__r', id: 'FEATURE-001', sha: shas[variant], baseRef: 'refs/remotes/origin/main', config, scenarios, criteriaHash: VCH, git });
  return { root, fh, clone, shas, args, worktrees };
}

// Real seams except the lock records (run id, groups, markers), the browser status and the evaluator (scripted). The process
// start is wrapped to record every port a run used (process ports, and the service ports carried by the api's URLs).
function seams(rec) {
  // FX_DEBUG=1 prints each sandboxed phase's result, each api scenario's result and the process output on a non-pass.
  const dbg = process.env.FX_DEBUG === '1';
  return {
    ...(dbg ? {
      runSandboxed: async (argv, o) => { const r = await SB.runSandboxed(argv, o); console.error('[fx] run', argv.join(' '), JSON.stringify(r).slice(0, 2000)); return r; },
      waitReady: async (ready, h) => { const ok = await PROC.waitReady(ready, h); if (!ok) console.error('[fx] not ready', ready.url, h.output?.().slice(-2000)); return ok; },
      runApiScenario: async (sc, base) => { const { runApiScenario } = await import(path.join(LIB, 'apicheck.mjs')); const r = await runApiScenario(sc, base); console.error('[fx] api', sc.id, JSON.stringify(r)); if (r.status !== 'pass') for (const h of rec.handles) console.error('[fx] out', h.output?.().slice(-1500)); return r; },
    } : {}),
    recordRunId: (id) => rec.runIds.push(id),
    recordGroup: () => {}, forgetGroup: () => {}, recordMarker: () => {},
    browserStatus: () => ({ ok: true }),
    serverArgv: () => ['/usr/bin/false'], profileText: () => '(version 1)\n',
    runUiScenario: scriptedEvaluator(rec.ui),
    startSandboxed: (argv, o) => {
      rec.ports.add(Number(o.env.PORT));
      for (const k of ['DATABASE_URL', 'REDIS_URL', 'API_URL', 'WEB_ORIGIN']) { const m = /127\.0\.0\.1:(\d+)/.exec(o.env[k] ?? ''); if (m) rec.ports.add(Number(m[1])); }
      const h = SB.startSandboxed(argv, o);
      rec.handles.push(h);
      return h;
    },
  };
}
const newRec = () => ({ runIds: [], ports: new Set(), ui: [], handles: [] });

// ---- cleanup that runs whatever happened ----------------------------------------------------------------------------------------
// Force-removes the containers labeled with the recorded run ids and any factory.run container that was not there before the case,
// in both cases only those that also carry this test's own factory.home tag (I-4: a real factory run or another test's FACTORY_HOME
// is never touched; label filters only: nothing without a factory.run label is ever listed or removed). Returns the removed ids.
// `docker` is the async seam ({ code, stdout, stderr }): the real CLI or tests/fixtures/fake-docker.mjs.
async function forceCleanup({ docker, runIds = [], beforeLabeled = new Set(), home }) {
  if (!/^[0-9a-f]{16}$/.test(String(home))) throw new Error('forceCleanup: home tag required');
  const ps = async (...filters) => { const r = await docker(['ps', '-aq', ...filters.flatMap((f) => ['--filter', f])]); if (r.code !== 0) throw new Error(`docker ps failed: ${r.stderr}`); return r.stdout.split('\n').map((l) => l.trim()).filter(Boolean); };
  const ids = new Set();
  const mine = `label=${SV.HOME_LABEL}=${home}`;
  for (const id of runIds) for (const c of await ps(`label=factory.run=${id}`, mine)) ids.add(c);
  for (const c of await ps('label=factory.run', mine)) if (!beforeLabeled.has(c)) ids.add(c);
  const removed = [];
  for (const c of ids) { const r = await docker(['rm', '-f', '-v', c]); if (r.code === 0) removed.push(c); }
  return removed;
}
// Process groups the run started that are still alive (an escape or a thrown verification): SIGKILL them.
const killLeftovers = (rec) => { for (const h of rec.handles ?? []) { if (!h?.pgid) continue; try { process.kill(-h.pgid, 'SIGKILL'); } catch { /* gone */ } } };

// Runs fn, then ALWAYS cleans up and then runs the leak check (assertNothingLeft), whether fn passed, failed or threw. A failure of
// fn wins (leftovers are then reported as a diagnostic); otherwise a leftover (anything force-removed, or a failed check) fails.
async function guarded({ fn, cleanup, check, diag = () => {} }) {
  let err = null; let out;
  try { out = await fn(); } catch (e) { err = e; }
  const problems = [];
  try {
    const removed = await cleanup();
    if (removed.length) problems.push(`containers had to be force-removed after the case: ${removed.join(', ')}`);
  } catch (e) { problems.push(`cleanup failed: ${e.message}`); }
  try { await check(); } catch (e) { problems.push(e.message); }
  const leak = problems.length ? new Error(problems.join('; ')) : null;
  if (err) { if (leak) diag(`cleanup/leak check after the failure: ${leak.message}`); throw err; }
  if (leak) throw leak;
  return out;
}
const guardRun = (t, w, rec, before, fn) => guarded({
  fn,
  cleanup: async () => { killLeftovers(rec); return forceCleanup({ docker: dockerSeam, runIds: rec.runIds, beforeLabeled: before.labeled, home: SV.homeTag(w.fh) }); },
  check: () => assertNothingLeft(w, rec, before),
  diag: (m) => t.diagnostic(m),
});

// The brief names the expected criterion ids (one line each, in order) and carries no scenario string (no leak). It does not pin
// the sentence: a fallback ("behaviour does not satisfy ...") or a better future line both pass.
function assertBrief(brief, ids, scenarios) {
  assert.equal(brief.length, ids.length, JSON.stringify(brief));
  const forbidden = [...VF.scenarioStrings(scenarios.scenarios, scenarios.canary)];
  ids.forEach((id, i) => {
    assert.match(brief[i], new RegExp(`(^|\\W)${id}(\\W|$)`));
    for (const f of forbidden) assert.ok(!brief[i].includes(f), `brief line ${i + 1} leaks a scenario string`);
  });
}

// Nothing of the run may remain: no container with its run ids (and no new labeled one at all), no new volume, no listener on any
// run port on either loopback, no other process holding a socket on one, no work, trash or run-temp entries, one worktree only.
async function assertNothingLeft(w, rec, before) {
  assert.ok(rec.runIds.length >= 1, 'a run id was recorded');
  for (const id of rec.runIds) assert.deepEqual(labeledRun(id), [], `containers of ${id} remain`);
  assert.deepEqual(labeledAll().filter((c) => !before.labeled.has(c)), [], 'a new factory.run container remains');
  assert.deepEqual([...volumes()].filter((v) => !before.volumes.has(v)), [], 'a new docker volume remains');
  assert.ok(rec.ports.size >= 4, `ports recorded: ${[...rec.ports]}`);
  for (const port of rec.ports) {
    for (const host of ['127.0.0.1', '::1']) assert.equal(await PROC.portInUse(port, host), false, `port ${port} still listening on ${host}`);
    const l = spawnSync('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-t'], { encoding: 'utf8' });
    const pids = (l.stdout || '').split('\n').map(Number).filter((p) => p && p !== process.pid);
    assert.deepEqual(pids, [], `a process still holds a socket on run port ${port}`);
  }
  const ls = (d) => { try { return fs.readdirSync(path.join(w.fh, d)); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
  assert.deepEqual(ls('work/o__r'), [], 'no work dir left');
  assert.deepEqual(ls('trash'), [], 'no trash left');
  assert.deepEqual(ls('tmp'), [], 'no run temp left');
  assert.equal(w.worktrees(), 1, 'only the clone itself is registered');
  assert.equal(ipcsCount(), before.ipcs, 'no SysV IPC entry was created');
}
const snapshot = () => ({ labeled: new Set(labeledAll()), volumes: volumes(), ipcs: ipcsCount() });

// ---- the cleanup guard itself (always runs; fake docker) ----------------------------------------------------------------------
test('cleanup guard: a failing case still removes its run-id containers and new factory.run ones of its own home, never anything else', async () => {
  const fake = createFakeDocker();
  const H = 'a1b2c3d4e5f60718';
  const L = (run, home = H) => ({ 'factory.run': run, 'factory.home': home });
  const mine = fake.add({ labels: L('v-aaaa') });
  const older = fake.add({ labels: L('v-old') }); // there before the case: left alone
  const other = fake.add({ labels: { com: 'x' } }); // a developer's container (no factory.run label): never touched
  const beforeLabeled = new Set((await fake.docker(['ps', '-aq', '--filter', 'label=factory.run'])).stdout.split('\n').filter(Boolean));
  let stray = null; let elsewhere = null; let checked = false; const diags = [];
  const boom = new Error('verifyFeature threw');
  await assert.rejects(guarded({
    fn: async () => { stray = fake.add({ labels: L('v-stray') }); elsewhere = fake.add({ labels: L('v-real', 'ffffffffffffffff') }); throw boom; },
    cleanup: () => forceCleanup({ docker: fake.docker, runIds: ['v-aaaa'], beforeLabeled, home: H }),
    check: () => { checked = true; },
    diag: (m) => diags.push(m),
  }), (e) => e === boom, 'the case failure is what is reported');
  const left = [...fake.containers.keys()];
  assert.ok(!left.includes(mine) && !left.includes(stray), 'run-id and new factory.run containers removed');
  assert.ok(left.includes(older) && left.includes(other), 'nothing else removed');
  assert.ok(left.includes(elsewhere), 'a new container of another FACTORY_HOME (a real factory run) is never removed');
  assert.equal(checked, true, 'the leak check runs on the failure path too');
  assert.match(diags.join('\n'), /force-removed/);
  for (const c of fake.calls.filter((x) => x.argv[0] === 'rm')) assert.ok([mine, stray].some((id) => c.argv.includes(id.slice(0, 12)) || c.argv.includes(id)));
  // a passing case whose cleanup had to remove something fails; a clean one passes and runs the check
  fake.add({ labels: L('v-bbbb') });
  await assert.rejects(guarded({ fn: async () => 1, cleanup: () => forceCleanup({ docker: fake.docker, runIds: ['v-bbbb'], beforeLabeled, home: H }), check: () => {} }), /force-removed/);
  beforeLabeled.add(elsewhere.slice(0, 12));
  assert.equal(await guarded({ fn: async () => 2, cleanup: () => forceCleanup({ docker: fake.docker, runIds: [], beforeLabeled, home: H }), check: () => {} }), 2);
  // a leak check that fails after a passing case fails the case
  await assert.rejects(guarded({ fn: async () => 3, cleanup: async () => [], check: () => { throw new Error('port 1 still listening'); } }), /port 1 still listening/);
});

describe('multi-service fixture, real Docker and sandbox', { skip: SKIP }, () => {
  test('cleanup guard with real Docker: a labeled container created by a case that then throws is removed', { timeout: 120000 }, async () => {
    const before = snapshot();
    const id = `v-proof${Date.now().toString(16)}`;
    const err = new Error('deliberate failure');
    await assert.rejects(guarded({
      fn: async () => { docker('create', '--label', `factory.run=${id}`, '--label', `factory.home=${SV.homeTag()}`, 'redis@sha256:71da9275c5f3fcb97d0fa0c8c5b36cc995327265420f17a04bfd544f458059f7'); assert.equal(labeledRun(id).length, 1); throw err; },
      cleanup: () => forceCleanup({ docker: dockerSeam, runIds: [id], beforeLabeled: before.labeled, home: SV.homeTag() }),
      check: () => {},
    }), (e) => e === err);
    assert.deepEqual(labeledRun(id), []);
    assert.deepEqual(labeledAll().filter((c) => !before.labeled.has(c)), []);
  });

  test('good implementation: api (RLS isolation, Redis counter) and ui scenarios pass, twice from fresh state; nothing is left', { timeout: 600000 }, async (t) => {
    for (let round = 1; round <= 2; round++) {
      const before = snapshot();
      const w = world(t);
      const rec = newRec();
      await guardRun(t, w, rec, before, async () => {
      const t0 = Date.now();
      const r = await VF.verifyFeature(w.args('good', doc([S1, S2, S3, U1])), seams(rec));
      const ms = Date.now() - t0;
      t.diagnostic(`round ${round}: verify ${ms} ms, run ids ${rec.runIds.join(',')}`);
      assert.equal(r.reused, false);
      assert.equal(r.verdict, 'pass', JSON.stringify({ results: r.doc?.results, faults: r.service_faults }));
      assert.deepEqual(r.doc.results.map((x) => [x.id, x.status, x.flaky]), [['S-1', 'pass', false], ['S-2', 'pass', false], ['S-3', 'pass', false], ['S-4', 'pass', false]]);
      assert.deepEqual(r.brief, []);
      assert.equal(rec.runIds.length, 1, 'no InfraFault retry');
      assert.equal(VD.readVerdict('o__r', 'FEATURE-001', w.shas.good).verdict, 'pass');
      // the browser reached the entry and the api only, never a service port
      assert.equal(rec.ui.length, 2, 'two ui runs');
      for (const u of rec.ui) {
        assert.equal(u.connectPorts.length, 2);
        assert.deepEqual(u.allowedOrigins, u.connectPorts.map((p) => `http://127.0.0.1:${p}`));
        assert.equal(u.startUrl, `${u.origin}/`);
      }
      });
    }
  });

  test('bad implementation (migration without the RLS policy): the tenant isolation scenarios fail, the counter passes; ui not run', { timeout: 600000 }, async (t) => {
    const before = snapshot();
    const w = world(t);
    const rec = newRec();
    const scenarios = doc([S1, S2, S3, U1]);
    await guardRun(t, w, rec, before, async () => {
    const r = await VF.verifyFeature(w.args('bad-rls', scenarios), seams(rec));
    assert.equal(r.verdict, 'fail');
    assert.deepEqual(r.doc.results.map((x) => [x.id, x.status]), [['S-1', 'fail'], ['S-2', 'fail'], ['S-3', 'pass'], ['S-4', 'blocked']]);
    assertBrief(r.brief, ['AC-1', 'AC-2'], scenarios);
    assert.equal(rec.ui.length, 0, 'the ui scenario is recorded blocked without a run');
    });
  });

  test('bad implementation (hardcoded port): the sandbox refuses the bind, readiness times out, the run is blocked, not a hold', { timeout: 600000 }, async (t) => {
    // a port free on both loopbacks right now (not a fixed one the host may be using): the sandbox, not a clash, must refuse it
    const port = await new Promise((res, rej) => { const x = net.createServer(); x.once('error', rej); x.listen(0, '127.0.0.1', () => { const p = x.address().port; x.close(() => res(p)); }); });
    if (await PROC.portInUse(port, '127.0.0.1') || await PROC.portInUse(port, '::1')) { t.skip(`port ${port} is in use on this host; cannot prove the sandbox refusal`); return; }
    const before = snapshot();
    const w = world(t, { badPort: port });
    const rec = newRec();
    const scenarios = doc([S3]);
    await guardRun(t, w, rec, before, async () => {
    const r = await VF.verifyFeature(w.args('bad-port', scenarios), seams(rec));
    assert.equal(r.verdict, 'fail');
    assert.deepEqual(r.doc.results.map((x) => [x.id, x.status]), [['S-3', 'blocked']]);
    assertBrief(r.brief, ['AC-3'], scenarios);
    assert.equal(rec.runIds.length, 1, 'a builder-side readiness timeout is never retried as infra');
    // the cause: the api's own output shows the sandbox refused the bind on the hardcoded port (both runs)
    const apiOut = rec.handles.map((h) => h.output?.() ?? '').filter((o) => /listen/.test(o));
    assert.equal(apiOut.length, 2, 'both runs started the api and it tried to listen');
    for (const o of apiOut) assert.match(o, new RegExp(`listen EPERM: operation not permitted 127\\.0\\.0\\.1:${port}`));
    assert.equal(await PROC.portInUse(port, '127.0.0.1'), false);
    });
  });
});
