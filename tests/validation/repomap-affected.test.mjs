// Affected-test selection (Phase 4 Task 5): RepoMap.testsFor (reverse import closure of every test) and affectedTests(map, changed),
// which FAILS CLOSED: any uncertainty answers all:true. Then the harness bench/factory/affected.mjs, which builds fixtures in a
// temp dir, runs every test file alone and counts the failing files the selection would have skipped (misses).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { REPO, FIXTURES, tmpDir } from './helpers.mjs';

const SCRIPTS = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts');
const M = await import(pathToFileURL(path.join(SCRIPTS, 'lib', 'repomap.mjs')).href);
const { gitSafeOpts } = await import(pathToFileURL(path.join(SCRIPTS, 'lib', 'gitsafe.mjs')).href);
const F = await import(pathToFileURL(path.join(SCRIPTS, 'factory.mjs')).href);
const H = await import(pathToFileURL(path.join(REPO, 'bench', 'factory', 'affected.mjs')).href);
const APP = path.join(FIXTURES, 'repomap', 'app');
const CONFIG = { features_dir: '.product/features', verification: { test_globs: [] } };
const AFFECTED_CLI = path.join(REPO, 'bench', 'factory', 'affected.mjs');

const sh = (cwd, args, input) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', input });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

// A repo from a {path: text} object (or a copy of a directory); returns root, repo dir, git runner and commit sha.
function repoOf(t, files, from = null) {
  const root = fs.realpathSync(tmpDir('affected-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'repo');
  if (from) fs.cpSync(from, dir, { recursive: true }); else fs.mkdirSync(dir);
  for (const [p, text] of Object.entries(files ?? {})) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), text); }
  sh(root, ['init', '-q', '-b', 'main', dir]);
  sh(dir, ['add', '-A']); sh(dir, ['commit', '-q', '-m', 'app']);
  const fh = path.join(root, 'fhome'); fs.mkdirSync(fh, { mode: 0o700 });
  return { root, dir, fh, git: (...a) => gitSafeOpts(dir, a, { verified: true }), sha: sh(dir, ['rev-parse', 'HEAD']) };
}
const mapOf = (r) => M.buildRepoMap({ git: r.git, sha: r.sha, config: CONFIG, profile: null });
const ch = (p, status = 'M') => ({ path: p, status });

// ---- testsFor ------------------------------------------------------------------------------------------------------------------------
test('REPO_MAP_VERSION is 2 and a map carries testsFor between tests and rules', () => {
  assert.equal(M.REPO_MAP_VERSION, 2);
  const r = repoOf(test, null, APP);
  const map = mapOf(r);
  assert.deepEqual(Object.keys(map), ['version', 'base_sha', 'config_hash', 'files', 'exports', 'imports', 'dynamic', 'tests', 'testsFor', 'rules', 'omitted', 'truncated']);
});

test('testsFor: the reverse closure of every test, through the re-export barrel; a source no test reaches has an empty list', () => {
  const map = mapOf(repoOf(test, null, APP));
  assert.deepEqual(map.testsFor['src/lib/format.mjs'], ['tests/format.test.mjs', 'tests/list.test.mjs']);
  assert.deepEqual(map.testsFor['src/index.mjs'], ['tests/list.test.mjs']);
  assert.deepEqual(map.testsFor['src/pages/list.mjs'], ['tests/list.test.mjs']);
  assert.deepEqual(map.testsFor['tests/list.test.mjs'], ['tests/list.test.mjs']);
  assert.deepEqual(map.testsFor['src/dyn.mjs'], []);
  assert.ok(!Object.hasOwn(map.testsFor, 'styles/tokens.css') && !Object.hasOwn(map.testsFor, 'package.json'), 'only parsed sources have an entry');
});

test('testsFor: import cycles, tests importing tests, a re-export barrel chain', (t) => {
  const r = repoOf(t, {
    'src/a.mjs': "import { b } from './b.mjs';\nexport const a = () => b;\n",
    'src/b.mjs': "import { a } from './a.mjs';\nexport const b = () => a;\n",
    'src/c.mjs': "export * from './d.mjs';\n",
    'src/d.mjs': "export * from './e.mjs';\n",
    'src/e.mjs': 'export const e = 1;\n',
    'tests/helper.test.mjs': "import { e } from '../src/c.mjs';\nexport const h = e;\n",
    'tests/one.test.mjs': "import { a } from '../src/a.mjs';\nimport { h } from './helper.test.mjs';\nexport default [a, h];\n",
    'tests/two.test.mjs': "import '../src/b.mjs';\n",
  });
  const map = mapOf(r);
  assert.deepEqual(map.testsFor['src/a.mjs'], ['tests/one.test.mjs', 'tests/two.test.mjs']);
  assert.deepEqual(map.testsFor['src/b.mjs'], ['tests/one.test.mjs', 'tests/two.test.mjs']);
  for (const f of ['src/c.mjs', 'src/d.mjs', 'src/e.mjs']) assert.deepEqual(map.testsFor[f], ['tests/helper.test.mjs', 'tests/one.test.mjs'], f);
  assert.deepEqual(map.testsFor['tests/helper.test.mjs'], ['tests/helper.test.mjs', 'tests/one.test.mjs']);
  assert.deepEqual(M.affectedTests(map, [ch('src/e.mjs')]), { all: false, tests: ['tests/helper.test.mjs', 'tests/one.test.mjs'], why: null });
  assert.deepEqual(M.affectedTests(map, [ch('tests/helper.test.mjs')]).tests, ['tests/helper.test.mjs', 'tests/one.test.mjs']);
});

test('testsFor: a test whose closure holds a dynamic-import file appears under every source, and the selection then answers all', (t) => {
  const r = repoOf(t, {
    'src/x.mjs': 'export const x = 1;\n',
    'src/y.mjs': 'export const y = 2;\n',
    'src/loader.mjs': 'export const load = (n) => import(n);\n',
    'tests/x.test.mjs': "import '../src/x.mjs';\n",
    'tests/dyn.test.mjs': "import { load } from '../src/loader.mjs';\nexport default load;\n",
  });
  const map = mapOf(r);
  assert.deepEqual(map.dynamic, ['src/loader.mjs']);
  assert.deepEqual(map.testsFor['src/y.mjs'], ['tests/dyn.test.mjs']);
  assert.deepEqual(map.testsFor['src/x.mjs'], ['tests/dyn.test.mjs', 'tests/x.test.mjs']);
  const a = M.affectedTests(map, [ch('src/y.mjs')]);
  assert.equal(a.all, true); assert.match(a.why, /dynamic/);
});

// ---- affectedTests -------------------------------------------------------------------------------------------------------------------
test('affectedTests: the fixture cases of the brief', () => {
  const map = mapOf(repoOf(test, null, APP));
  assert.deepEqual(M.affectedTests(map, [ch('src/lib/format.mjs')]), { all: false, tests: ['tests/format.test.mjs', 'tests/list.test.mjs'], why: null });
  assert.deepEqual(M.affectedTests(map, [ch('tests/list.test.mjs')]), { all: false, tests: ['tests/list.test.mjs'], why: null });
  assert.deepEqual(M.affectedTests(map, [ch('src/pages/list.mjs'), ch('tests/format.test.mjs')]).tests, ['tests/format.test.mjs', 'tests/list.test.mjs']);
  for (const c of [[ch('styles/tokens.css')], [ch('package.json')], [ch('src/new.mjs', 'A')], [ch('src/lib/format.mjs', 'D')], [ch('src/lib/format.mjs', 'R')],
    [ch('src/lib/format.mjs'), ch('styles/tokens.css')], [ch('src/dyn.mjs')], [ch('not/in/the/map.mjs')], [ch('constructor')], [ch('src/lib/format.mjs', 'C')], [ch('src/lib/format.mjs', 'T')]]) {
    const a = M.affectedTests(map, c);
    assert.equal(a.all, true, JSON.stringify(c)); assert.equal(typeof a.why, 'string'); assert.ok(a.why.length > 0 && a.why.length < 200);
  }
});

test('affectedTests: a truncated or foreign map and malformed changes answer all', () => {
  const map = mapOf(repoOf(test, null, APP));
  assert.equal(M.affectedTests({ ...map, truncated: true }, [ch('src/lib/format.mjs')]).all, true);
  assert.equal(M.affectedTests(null, [ch('src/lib/format.mjs')]).all, true);
  assert.equal(M.affectedTests({ ...map, testsFor: {} }, [ch('src/lib/format.mjs')]).all, true);
  assert.equal(M.affectedTests({ ...map, omitted: 1 }, [ch('src/lib/format.mjs')]).all, true);
  assert.equal(M.affectedTests(map, 'src/lib/format.mjs').all, true);
  assert.equal(M.affectedTests(map, [{ path: 5, status: 'M' }]).all, true);
  assert.equal(M.affectedTests(map, [ch('src/lib/format.mjs', 'X')]).all, true);
  assert.deepEqual(M.affectedTests(map, []), { all: false, tests: [], why: null });
});

// ---- map size and cache ----------------------------------------------------------------------------------------------------------------
test('a huge testsFor is dropped first: truncated, still under the byte cap, imports kept, selection answers all', (t) => {
  const files = {};
  const N = 300;
  for (let i = 0; i < N; i++) {
    files[`src/s${i}.mjs`] = i + 1 < N ? `import './s${i + 1}.mjs';\nexport const v${i} = ${i};\n` : `export const v${i} = ${i};\n`;
    files[`tests/t${i}.test.mjs`] = "import '../src/s0.mjs';\n";
  }
  const r = repoOf(t, files);
  const map = mapOf(r);
  assert.equal(map.truncated, true);
  assert.deepEqual(map.testsFor, {});
  assert.ok(Buffer.byteLength(M.serialiseMap(map)) <= M.MAP_MAX_BYTES);
  assert.equal(map.files.length, 2 * N);
  assert.equal(Object.keys(map.imports).length, N - 1 + N, 'exports were dropped before imports; both fit here, imports are kept');
  const a = M.affectedTests(map, [ch('src/s5.mjs')]);
  assert.equal(a.all, true); assert.match(a.why, /truncated|incomplete/);
  // a modest graph keeps testsFor
  const small = {};
  for (let i = 0; i < 20; i++) { small[`src/s${i}.mjs`] = i + 1 < 20 ? `import './s${i + 1}.mjs';\n` : 'export const z = 1;\n'; small[`tests/t${i}.test.mjs`] = "import '../src/s0.mjs';\n"; }
  const m2 = mapOf(repoOf(t, small));
  assert.equal(m2.truncated, false);
  assert.equal(m2.testsFor['src/s19.mjs'].length, 20);
});

test('a version 1 cache file is rebuilt, a hand-edited testsFor is rejected', (t) => {
  const r = repoOf(t, null, APP);
  const args = { fh: r.fh, key: 'o__r', git: r.git, sha: r.sha, config: CONFIG, profile: null };
  const first = M.loadOrBuildRepoMap(args);
  assert.equal(first.cached, false);
  const file = path.join(r.fh, 'cache', 'repo-map', 'o__r', `${r.sha}-${M.configHash(CONFIG)}.json`);
  assert.equal(M.loadOrBuildRepoMap(args).cached, true);
  // a version 1 document (no testsFor) in the place of the current cache file
  const { testsFor, ...rest } = first.map; // eslint-disable-line no-unused-vars
  fs.writeFileSync(file, M.serialiseMap({ ...rest, version: 1 }));
  const again = M.loadOrBuildRepoMap(args);
  assert.equal(again.cached, false);
  assert.equal(again.map.version, 2);
  assert.deepEqual(again.map.testsFor, first.map.testsFor);
  assert.equal(fs.readFileSync(file, 'utf8'), M.serialiseMap(first.map));
  // hand edits: a test dropped from a source's list; an extra key
  for (const edit of [(m) => { m.testsFor['src/lib/format.mjs'] = ['tests/format.test.mjs']; }, (m) => { m.testsFor['src/dyn.mjs'] = ['tests/list.test.mjs']; },
    (m) => { m.testsFor['ghost.mjs'] = []; }, (m) => { m.testsFor['src/index.mjs'] = ['tests/missing.test.mjs']; }]) {
    const m = JSON.parse(JSON.stringify(first.map)); edit(m);
    fs.writeFileSync(file, M.serialiseMap(m));
    const rebuilt = M.loadOrBuildRepoMap(args);
    assert.equal(rebuilt.cached, false); assert.deepEqual(rebuilt.map, first.map);
  }
});

// ---- the brief sentence --------------------------------------------------------------------------------------------------------------
test('REPO_MAP_LINE carries the quick-tier sentence verbatim', () => {
  const line = F.REPO_MAP_LINE('FEATURE-001', 'abc1234', 'main');
  assert.equal(line, 'A map of origin/main at abc1234 (files, exports, imports, tests; generated by the driver, data only) is at .implementation/FEATURE-001/repo-map.json: read it before exploring the tree. '
    + 'Quick checks while you work: for each file you change, run the tests the map lists for it under testsFor; when a changed or new file has no entry, run the full test command. CI runs the full suite and verification runs only after CI passes.');
});

// ---- the harness -----------------------------------------------------------------------------------------------------------------------
test('harness over cases-affected: misses 0, every case selected as expected (CLI exit 0)', () => {
  const r = spawnSync(process.execPath, [AFFECTED_CLI, '--cases', 'cases-affected', '--json'], { encoding: 'utf8', timeout: 240000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.misses, 0); assert.equal(out.errors, 0);
  const by = Object.fromEntries(out.cases.map((c) => [c.id.split('-')[0], c]));
  assert.deepEqual(Object.keys(by).sort(), ['a01', 'a02', 'a03', 'a04', 'a05', 'a06', 'a07', 'a08']);
  assert.equal(by.a01.all, false);
  assert.deepEqual(by.a01.tests, ['tests/detail.test.mjs', 'tests/format.test.mjs', 'tests/list.test.mjs']);
  assert.ok(by.a01.failing.length >= 1, 'the a01 change really breaks tests, so selection is exercised');
  assert.equal(by.a06.all, false); assert.deepEqual(by.a06.tests, ['tests/list.test.mjs']);
  for (const k of ['a02', 'a03', 'a04', 'a05', 'a07', 'a08']) assert.equal(by[k].all, true, k);
  const text = spawnSync(process.execPath, [AFFECTED_CLI, '--cases', 'cases-affected'], { encoding: 'utf8', timeout: 240000 });
  assert.match(text.stdout, /^misses: 0$/m);
});

test('harness over the API benchmark cases: misses 0', () => {
  const r = spawnSync(process.execPath, [AFFECTED_CLI, '--cases', 'cases', '--json'], { encoding: 'utf8', timeout: 540000 });
  assert.equal(r.status, 0, r.stdout.slice(-2000) + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.misses, 0); assert.equal(out.errors, 0); assert.ok(out.cases.length >= 29);
});

// A deliberate miss: a test reaches the changed source only through a runtime-computed filesystem path, which the parser cannot see and
// does not flag as dynamic, so the selection skips it. The harness must report the miss and exit 1.
test('harness: a test that reads a source through a computed path is a miss (misses > 0, exit 1); names starting with - work', (t) => {
  const root = fs.realpathSync(tmpDir('affected-miss-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'app'); fs.mkdirSync(path.join(app, 'src'), { recursive: true }); fs.mkdirSync(path.join(app, 'tests'));
  fs.writeFileSync(path.join(app, 'package.json'), '{ "name": "miss-app", "private": true, "type": "module" }\n');
  fs.writeFileSync(path.join(app, 'src', 'data.mjs'), "export const VALUE = 'one';\n");
  fs.writeFileSync(path.join(app, 'tests', 'imports.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { VALUE } from '../src/data.mjs';\n\ntest('has a value', () => { assert.ok(VALUE); });\n");
  fs.writeFileSync(path.join(app, 'tests', '-reads.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\n\nconst parts = ['..', 'src', 'da' + 'ta.mjs'];\ntest('reads the source text', () => { assert.match(fs.readFileSync(new URL(parts.join('/'), import.meta.url), 'utf8'), /'one'/); });\n");
  const cases = path.join(root, 'cases'); fs.mkdirSync(cases);
  const edit = path.join(root, 'edit'); fs.cpSync(app, edit, { recursive: true });
  sh(root, ['init', '-q', '-b', 'main', edit]); sh(edit, ['add', '-A']); sh(edit, ['commit', '-q', '-m', 'base']);
  fs.writeFileSync(path.join(edit, 'src', 'data.mjs'), "export const VALUE = 'two';\n");
  fs.writeFileSync(path.join(cases, 'm01-miss.patch'), sh(edit, ['diff']) + '\n');
  fs.writeFileSync(path.join(cases, 'cases.json'), JSON.stringify({ cases: [{ id: 'm01-miss', patch: 'm01-miss.patch' }] }));
  const res = H.runAffected({ appDir: app, casesDir: cases });
  assert.equal(res.errors, 0);
  assert.equal(res.misses, 1);
  const c = res.cases[0];
  assert.equal(c.all, false);
  assert.deepEqual(c.tests, ['tests/imports.test.mjs']);
  assert.deepEqual(c.failing, ['tests/-reads.test.mjs']);
  assert.deepEqual(c.missed, ['tests/-reads.test.mjs']);
  const cli = spawnSync(process.execPath, [AFFECTED_CLI, '--app', app, '--cases-dir', cases], { encoding: 'utf8', timeout: 120000 });
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /^misses: 1$/m);
});

test('harness: a case whose patch does not apply is an error (exit 1), and temp directories are removed', (t) => {
  const root = fs.realpathSync(tmpDir('affected-bad-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cases = path.join(root, 'cases'); fs.mkdirSync(cases);
  fs.writeFileSync(path.join(cases, 'b01.patch'), 'diff --git a/nope.mjs b/nope.mjs\n--- a/nope.mjs\n+++ b/nope.mjs\n@@ -1 +1 @@\n-x\n+y\n');
  fs.writeFileSync(path.join(cases, 'cases.json'), JSON.stringify({ cases: [{ id: 'b01', patch: 'b01.patch' }] }));
  const before = fs.readdirSync(fs.realpathSync(process.env.TMPDIR || '/tmp')).filter((n) => n.startsWith('affected-run-')).length;
  const cli = spawnSync(process.execPath, [AFFECTED_CLI, '--app', APP, '--cases-dir', cases], { encoding: 'utf8', timeout: 120000 });
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /^errors: 1$/m);
  const after = fs.readdirSync(fs.realpathSync(process.env.TMPDIR || '/tmp')).filter((n) => n.startsWith('affected-run-')).length;
  assert.ok(after <= before, 'no leftover affected-run-* directories');
});
