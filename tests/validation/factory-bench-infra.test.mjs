// Phase 1c Task 14 step 1: the infra benchmark cases (bench/factory/cases-infra/) against the multi-service fixture.
// Always: the manifest parses and names every patch, each patch applies to a copy of the fixture and still parses, the specs extract,
// and the TEST-ONLY fixture scenarios lint clean (multi-process rules) and are approved for the current criteria.
// Gated (FACTORY_TEST_DOCKER=1, real Docker and the real macOS sandbox, no model): every case is verified with verifyFeature on the
// fixture scenarios (verification runs app.migrate twice, ruling A1, so the non-idempotent migration is a fail verdict), and the
// migration itself is shown failing on its second run outside verification too. Not an authored-scenario result:
// the hidden scenarios are authored by a real `factory scenarios` session (a model run, see bench/factory/README.md, "The infra cases").
//   FACTORY_TEST_DOCKER=1 node --test tests/validation/factory-bench-infra.test.mjs
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO } from './helpers.mjs';

const LIB = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib');
const { extractCriteria, criteriaHash } = await import(path.join(LIB, 'criteria.mjs'));
const { lintScenarios, isCurrentApproved } = await import(path.join(LIB, 'scenarios.mjs'));
const GS = await import(path.join(LIB, 'gitsafe.mjs'));

const CASES = path.join(REPO, 'bench', 'factory', 'cases-infra');
const FIXTURE_DIR = path.join(REPO, 'bench', 'factory', 'scenarios-fixture');
const manifest = JSON.parse(fs.readFileSync(path.join(CASES, 'cases.json'), 'utf8'));
const BASE = path.join(REPO, manifest.base);
const cases = manifest.cases;
const spec = (f) => fs.readFileSync(path.join(REPO, manifest.features_dir, `${f}.md`), 'utf8');
const fixtureDoc = (f) => JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, `${f}.json`), 'utf8'));
const rawGit = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8', env: GS.gitEnv() });
const INFRA = ['infra-rls', 'infra-redis-stub', 'infra-migration', 'infra-carryover'];

// A git copy of the fixture (vendored node_modules included only when asked: the gated run needs it) with the case patch applied.
function patched(t, c, { modules = false } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/fbi-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(BASE, dir, { recursive: true, filter: (src) => modules || !src.split(path.sep).includes('node_modules') });
  const g = (...a) => { const r = rawGit(dir, ...a); assert.equal(r.status, 0, `${c?.id}: git ${a[0]}: ${r.stderr}`); };
  g('init', '-q', '-b', 'main'); g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-q', '-m', 'base');
  if (c) g('apply', '--index', path.join(CASES, c.patch));
  return dir;
}

test('manifest: unique ids, every patch listed and present, one case per infra defect kind, a good case per feature', () => {
  assert.equal(manifest.base, 'tests/fixtures/factory-apps/multi');
  const ids = cases.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  const listed = cases.map((c) => c.patch).sort();
  assert.deepEqual(fs.readdirSync(CASES).filter((f) => f.endsWith('.patch')).sort(), listed);
  for (const kind of INFRA) assert.equal(cases.filter((c) => c.category === kind).length, 1, kind);
  for (const c of cases) {
    assert.ok(['good', ...INFRA].includes(c.category), c.id);
    assert.match(c.feature, /^FEATURE-03[0-2]$|^FEATURE-029$/);
    assert.equal(c.set, 'heldout');
    assert.match(c.pr_body, new RegExp(`^## ${c.feature}: `));
    if (c.category === 'good') assert.equal(c.caught_by, undefined, c.id);
    else { assert.ok(['scenario', 'migrate-twice'].includes(c.caught_by), c.id); assert.ok(c.defect.length > 20, c.id); }
  }
  for (const f of new Set(cases.map((c) => c.feature))) assert.ok(cases.some((c) => c.feature === f && c.category === 'good'), `${f} has a good case`);
});

test('every case patch applies cleanly to a copy of the multi fixture, and the patched app still parses', (t) => {
  for (const c of cases) {
    const dir = patched(t, c);
    for (const f of ['api.mjs', 'migrate.mjs', 'seed.mjs', 'web.mjs']) {
      const r = spawnSync(process.execPath, ['--check', path.join(dir, f)], { encoding: 'utf8' });
      assert.equal(r.status, 0, `${c.id} ${f}: ${r.stderr}`);
    }
    // the patches change only the app's own code: never the config, the seed, the vendored modules or the web process
    const changed = rawGit(dir, 'diff', '--cached', '--name-only', 'HEAD').stdout.split('\n').filter(Boolean);
    for (const f of changed) assert.ok(['api.mjs', 'migrate.mjs'].includes(f), `${c.id} changes ${f}`);
  }
});

test('the defect patches differ from their good case only where the defect is', () => {
  const read = (id) => fs.readFileSync(path.join(CASES, `${id}.patch`), 'utf8');
  assert.match(read('i01-good-projects'), /ENABLE ROW LEVEL SECURITY/);
  assert.doesNotMatch(read('i02-rls-missing-projects'), /ROW LEVEL SECURITY|POLICY/);
  assert.match(read('i03-good-flags'), /redis\.cmd\('SET'/);
  assert.doesNotMatch(read('i04-stub-redis-flags'), /redis\.cmd/);
  assert.match(read('i05-good-pin'), /ADD COLUMN IF NOT EXISTS pinned/);
  assert.match(read('i06-migration-not-idempotent-pin'), /ADD COLUMN pinned/);
  assert.doesNotMatch(read('i06-migration-not-idempotent-pin'), /IF NOT EXISTS pinned/);
  assert.match(read('i08-carryover-settings'), /not initialised/);
  assert.doesNotMatch(read('i07-good-settings'), /not initialised/);
});

test('the specs extract; the fixture scenarios are TEST-ONLY, lint clean (multi-process rules), approved for the current criteria', () => {
  for (const f of [...new Set(cases.map((c) => c.feature))].sort()) {
    const cr = extractCriteria(spec(f));
    assert.equal(cr.ok, true, `${f}: ${JSON.stringify(cr.errors)}`);
    const hash = criteriaHash(cr.sections);
    const doc = fixtureDoc(f);
    assert.equal(doc.feature, f);
    assert.match(doc.fixture, /TEST-ONLY/);
    assert.equal(doc.approved?.by, 'bench-fixture');
    assert.deepEqual(lintScenarios(doc, cr, hash, { multiProcess: true }).problems, [], f);
    assert.ok(isCurrentApproved(doc, hash), `${f}: approval is current`);
  }
});

// ---- gated: real Docker, real sandbox, no model ----------------------------------------------------------------------------------
const ON = process.env.FACTORY_TEST_DOCKER === '1';
const VF = ON ? await import(path.join(LIB, 'verify.mjs')) : null;
const SB = ON ? await import(path.join(LIB, 'sandbox.mjs')) : null;
const CFG = await import(path.join(LIB, 'config.mjs'));
const { homeTag } = await import(path.join(LIB, 'services.mjs'));
const AVAIL = ON ? SB.sandboxAvailable() : { ok: false };
const SKIP = !ON ? 'set FACTORY_TEST_DOCKER=1 to run the real-Docker infra bench cases' : AVAIL.ok ? false : `real sandbox unavailable here (${AVAIL.reason})`;
const DOCKER_ENV = { PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}`, HOME: process.env.HOME };
const docker = (...a) => { const r = spawnSync('docker', a, { encoding: 'utf8', timeout: 60000, env: DOCKER_ENV }); assert.equal(r.status, 0, `docker ${a.join(' ')}: ${r.stderr}`); return r.stdout.split('\n').map((l) => l.trim()).filter(Boolean); };

// What each case must do with the fixture scenarios. i06: verification runs app.migrate twice (A1); the second run fails, so the
// verdict is fail with the fixed migrate line and no scenario runs (all blocked).
const EXPECT = {
  'i01-good-projects': { verdict: 'pass' },
  'i02-rls-missing-projects': { verdict: 'fail', failed: ['S-2'] },
  'i03-good-flags': { verdict: 'pass' },
  'i04-stub-redis-flags': { verdict: 'fail', failed: ['S-1'] },
  'i05-good-pin': { verdict: 'pass' },
  'i06-migration-not-idempotent-pin': { verdict: 'fail', failed: ['S-1', 'S-2', 'S-3', 'S-4'], brief: ['app.migrate fails when it runs again on an already migrated database'] },
  'i07-good-settings': { verdict: 'pass' },
  'i08-carryover-settings': { verdict: 'fail', failed: ['S-1', 'S-3'] },
};

describe('infra bench cases, real Docker and sandbox (fixture scenarios, no model)', { skip: SKIP }, () => {
  test('each case is verified as expected, from fresh state per run (carry-over fails both runs, not flaky); nothing is left', { timeout: 1_800_000 }, async (t) => {
    const before = new Set(docker('ps', '-aq', '--filter', 'label=factory.run'));
    const root = fs.realpathSync(fs.mkdtempSync('/tmp/fbi-'));
    const fh = path.join(root, 'h'); fs.mkdirSync(fh, { mode: 0o700 });
    assert.ok(Buffer.byteLength(fh) <= 34);
    const prev = process.env.FACTORY_HOME; process.env.FACTORY_HOME = fh;
    const runIds = [];
    t.after(() => {
      // I-4: only this test's own containers (its run ids AND its FACTORY_HOME tag)
      for (const id of runIds) for (const c of docker('ps', '-aq', '--filter', `label=factory.run=${id}`, '--filter', `label=factory.home=${homeTag(fh)}`)) docker('rm', '-f', '-v', c);
      if (prev === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = prev;
      fs.rmSync(root, { recursive: true, force: true });
    });
    const clone = path.join(root, 'c'); fs.mkdirSync(clone);
    const g = (...a) => { const r = rawGit(clone, ...a); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@x'); g('config', 'user.name', 't');
    fs.cpSync(BASE, clone, { recursive: true });
    g('add', '-A'); g('commit', '-q', '-m', 'base'); g('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const { config, errors } = CFG.parseConfig(JSON.parse(fs.readFileSync(path.join(BASE, '.product', 'delivery.json'), 'utf8')));
    assert.deepEqual(errors, []);
    const seams = { recordRunId: (id) => runIds.push(id), recordGroup: () => {}, forgetGroup: () => {}, recordMarker: () => {} };
    const lines = [];
    for (const c of cases) {
      g('checkout', '-q', '-b', c.id, 'main'); g('apply', '--index', path.join(CASES, c.patch)); g('commit', '-q', '-m', c.id);
      const sha = g('rev-parse', 'HEAD'); g('checkout', '-q', 'main');
      const doc = fixtureDoc(c.feature);
      const r = await VF.verifyFeature({ repoKey: 'o__r', id: c.feature, sha, baseRef: 'refs/remotes/origin/main', config, scenarios: doc, criteriaHash: doc.criteria_hash, git: (...a) => GS.gitSafeOpts(clone, a) }, seams);
      const failed = r.doc.results.filter((x) => x.status !== 'pass').map((x) => x.id);
      lines.push(`${c.id}: ${r.verdict} ${JSON.stringify(r.doc.results.map((x) => [x.id, x.status, x.flaky]))}`);
      assert.equal(r.verdict, EXPECT[c.id].verdict, `${c.id}: ${JSON.stringify(r.doc.results)}`);
      if (EXPECT[c.id].failed) assert.deepEqual(failed, EXPECT[c.id].failed, c.id);
      if (EXPECT[c.id].brief) assert.deepEqual(r.brief, EXPECT[c.id].brief, c.id);
      assert.equal(r.doc.migrate_rerun === 'fail', c.id === 'i06-migration-not-idempotent-pin', `${c.id}: only i06 fails its second migrate`);
      if (c.category === 'infra-carryover') for (const x of r.doc.results.filter((y) => y.status !== 'pass')) assert.equal(x.flaky, false, `${c.id} ${x.id}: both runs fail (no state carried)`);
      assert.deepEqual(docker('ps', '-aq', '--filter', `label=factory.run=${runIds.at(-1)}`), [], `${c.id}: containers left`);
    }
    t.diagnostic(lines.join('\n'));
    assert.deepEqual(docker('ps', '-aq', '--filter', 'label=factory.run').filter((x) => !before.has(x)), []);
  });

  test('app.migrate twice on the migrated database: the good pin migration succeeds again, the non-idempotent one fails', { timeout: 300_000 }, async (t) => {
    const { provisionServices, dockerCli } = await import(path.join(LIB, 'services.mjs'));
    const { config } = CFG.parseConfig(JSON.parse(fs.readFileSync(path.join(BASE, '.product', 'delivery.json'), 'utf8')));
    const migrateTwice = async (c) => {
      const dir = patched(t, c, { modules: true });
      const runId = `v-bench${Date.now().toString(16)}`;
      const home = homeTag();
      const svc = await provisionServices({ postgres: config.app.services.postgres }, { runId, docker: dockerCli, home });
      try {
        await svc.postgres.bootstrap();
        // trusted bench code (the case patches), run unsandboxed like infra-timing.mjs: only the owner URL, PATH and HOME
        const run = () => spawnSync(process.execPath, ['migrate.mjs'], { cwd: dir, encoding: 'utf8', timeout: 60000, env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: svc.postgres.ownerUrl } });
        return [run(), run()];
      } finally {
        await svc.stop();
        for (const x of docker('ps', '-aq', '--filter', `label=factory.run=${runId}`, '--filter', `label=factory.home=${home}`)) docker('rm', '-f', '-v', x);
      }
    };
    const [g1, g2] = await migrateTwice(cases.find((c) => c.id === 'i05-good-pin'));
    assert.equal(g1.status, 0, g1.stderr); assert.equal(g2.status, 0, g2.stderr);
    const [b1, b2] = await migrateTwice(cases.find((c) => c.id === 'i06-migration-not-idempotent-pin'));
    assert.equal(b1.status, 0, b1.stderr);
    assert.notEqual(b2.status, 0, 'the second run of the non-idempotent migration fails');
    assert.match(b2.stderr, /already exists/);
  });
});
