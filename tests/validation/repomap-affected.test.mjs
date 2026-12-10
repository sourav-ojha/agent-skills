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
test('REPO_MAP_VERSION is 5 and a map carries testsFor between tests and rules', () => {
  assert.equal(M.REPO_MAP_VERSION, 5);
  const r = repoOf(test, null, APP);
  const map = mapOf(r);
  assert.deepEqual(Object.keys(map), ['version', 'base_sha', 'config_hash', 'files', 'exports', 'imports', 'dynamic', 'tests', 'testsFor', 'rules', 'omitted', 'truncated']);
});

test('testsFor: the reverse closure of every test, through the re-export barrel; a source no test reaches has no entry', () => {
  const map = mapOf(repoOf(test, null, APP));
  assert.deepEqual(map.testsFor['src/lib/format.mjs'], ['tests/format.test.mjs', 'tests/list.test.mjs']);
  assert.deepEqual(map.testsFor['src/index.mjs'], ['tests/list.test.mjs']);
  assert.deepEqual(map.testsFor['src/pages/list.mjs'], ['tests/list.test.mjs']);
  assert.deepEqual(map.testsFor['tests/list.test.mjs'], ['tests/list.test.mjs']);
  assert.ok(!Object.hasOwn(map.testsFor, 'src/dyn.mjs'), 'a source no test reaches has no entry (M1)');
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

test('testsFor: a test whose closure holds a dynamic-import file appears under every source, so the selection includes it without answering all (r2 ruling)', (t) => {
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
  assert.deepEqual(M.affectedTests(map, [ch('src/y.mjs')]), { all: false, tests: ['tests/dyn.test.mjs'], why: null });
  assert.deepEqual(M.affectedTests(map, [ch('src/x.mjs')]).tests, ['tests/dyn.test.mjs', 'tests/x.test.mjs']);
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
  assert.equal(again.map.version, 5);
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
  assert.deepEqual(Object.keys(by).sort(), ['a01', 'a02', 'a03', 'a04', 'a05', 'a06', 'a07', 'a08', 'a09', 'a10', 'a11']);
  assert.equal(by.a01.all, false);
  assert.deepEqual(by.a01.tests, ['tests/detail.test.mjs', 'tests/format.test.mjs', 'tests/list.test.mjs']);
  assert.ok(by.a01.failing.length >= 1, 'the a01 change really breaks tests, so selection is exercised');
  assert.equal(by.a06.all, false); assert.deepEqual(by.a06.tests, ['tests/list.test.mjs']);
  for (const k of ['a02', 'a03', 'a04', 'a05', 'a07', 'a08', 'a11']) assert.equal(by[k].all, true, k);
  // a09/a10: the failing test is dynamic, so it is in the always set and selected without an `all` answer (r2 ruling); a11 (a css file
  // read at runtime, no testsFor entry) is the case where `all` is what catches the failing test
  for (const k of ['a09', 'a10']) { assert.equal(by[k].all, false, k); assert.deepEqual(by[k].tests, ['tests/dyn.test.mjs', 'tests/tokens.test.mjs'], k); for (const f of by[k].failing) assert.ok(by[k].tests.includes(f), `${k} ${f}`); }
  for (const k of ['a09', 'a10', 'a11']) assert.ok(by[k].failing.length >= 1, `${k} breaks a test`);
  assert.deepEqual(by.a10.failing, ['tests/dyn.test.mjs']);
  assert.deepEqual(by.a11.failing, ['tests/tokens.test.mjs']);
  assert.equal(by.a09.base_failing.length, 0);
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
  fs.writeFileSync(path.join(app, 'tests', '-reads.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\n\nconst parts = ['src', 'da' + 'ta.mjs'];\ntest('reads the source text', () => { assert.match(fs.readFileSync(parts.join('/'), 'utf8'), /'one'/); });\n");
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
  const priv = path.join(root, 'tmp'); fs.mkdirSync(priv); // a private TMPDIR: overlapping runs cannot touch the check
  const cli = spawnSync(process.execPath, [AFFECTED_CLI, '--app', APP, '--cases-dir', cases], { encoding: 'utf8', timeout: 120000, env: { ...process.env, TMPDIR: priv } });
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /^errors: 1$/m);
  assert.deepEqual(fs.readdirSync(priv), [], 'no leftover affected-run-* directories');
});

// ---- fail closed on every dependency the parser cannot resolve (review I1) -----------------------------------------------------------------
const PKG = '{ "name": "probe-app", "type": "module", "imports": { "#data": "./src/data.mjs" }, "exports": { "./data": "./src/data.mjs" }, "dependencies": { "left-pad": "1.0.0", "@acme/lib": "workspace:*", "@scope/real": "2.0.0" } }\n';
const chk = (imp) => `import test from 'node:test';\nimport assert from 'node:assert/strict';\n${imp}\ntest('p', () => { assert.equal(VALUE, 'one'); });\n`;
const GOOD = "import test from 'node:test';\nimport { VALUE } from '../src/data.mjs';\ntest('g', () => {});\n";
// A probe test `p` reaches src/data.mjs in a way the static graph may not see. The selection for a change of data.mjs must either
// answer all or include p.
function covers(t, extra, p = 'tests/p.test.mjs') {
  const r = repoOf(t, { 'package.json': PKG, 'src/data.mjs': "export const VALUE = 'one';\n", 'tests/good.test.mjs': GOOD, ...extra });
  const a = M.affectedTests(mapOf(r), [ch('src/data.mjs')]);
  return { a, ok: a.all || a.tests.includes(p) };
}
const UNSEEN = {
  'query string': { 'tests/p.test.mjs': chk("import { VALUE } from '../src/data.mjs?v=1';") },
  'hash specifier': { 'tests/p.test.mjs': chk("import { VALUE } from '../src/data.mjs#h';") },
  'case mismatch': { 'tests/p.test.mjs': chk("import { VALUE } from '../src/Data.mjs';") },
  'package.json imports alias': { 'tests/p.test.mjs': chk("import { VALUE } from '#data';") },
  'package self reference': { 'tests/p.test.mjs': chk("import { VALUE } from 'probe-app/data';") },
  'tsconfig paths alias': { 'tests/p.test.mjs': chk("import { VALUE } from '@/data';") },
  'tilde alias': { 'tests/p.test.mjs': chk("import { VALUE } from '~/data';") },
  'workspace package': { 'tests/p.test.mjs': chk("import { VALUE } from '@acme/lib/data';") },
  'undeclared bare name': { 'tests/p.test.mjs': chk("import { VALUE } from 'some-hoisted-pkg';") },
  'specifier on the line after from': { 'tests/p.test.mjs': chk("import { VALUE } from\n  '../src/data.mjs';") },
  'line starting with a block comment': { 'tests/p.test.mjs': chk("/* eslint-disable */ import { VALUE } from '../src/data.mjs';") },
  'createRequire': { 'tests/p.test.mjs': chk("import { createRequire } from 'node:module';\nconst load = createRequire(import.meta.url);\nconst { VALUE } = load('../src/data.mjs');") },
  'import.meta.glob': { 'tests/p.test.mjs': chk("const mods = import.meta.glob('../src/*.mjs'); const VALUE = 'one';") },
  'import.meta.url file read': { 'tests/p.test.mjs': chk("import fs from 'node:fs';\nconst VALUE = /'(\\w+)'/.exec(fs.readFileSync(new URL('../src/data.mjs', import.meta.url), 'utf8'))[1];") },
  'a .vue intermediate': { 'src/comp.vue': "<script>import { VALUE } from './data.mjs';</script>\n", 'tests/p.test.mjs': chk("import { VALUE } from '../src/comp.vue';") },
  'a relative import that resolves to nothing': { 'tests/p.test.mjs': chk("import { VALUE } from '../src/gone.mjs'; ") },
};
for (const [name, extra] of Object.entries(UNSEEN)) {
  test(`fails closed: ${name}`, (t) => {
    const { a, ok } = covers(t, extra);
    assert.ok(ok, JSON.stringify(a));
  });
}

test('typescript conventions: .mts/.cts are parsed, a .js specifier finds the .ts source, a .mts test is runnable', (t) => {
  let { a } = covers(t, { 'tests/p.test.mts': chk("import { VALUE } from '../src/data.mjs';") }, 'tests/p.test.mts');
  assert.ok(a.all || a.tests.includes('tests/p.test.mts'), JSON.stringify(a));
  const r = repoOf(t, { 'src/data.ts': "export const VALUE = 'one';\n", 'src/util.ts': "export { VALUE } from './data.js';\n", 'tests/p.test.ts': chk("import { VALUE } from '../src/util.js';"),
    'src/h.mts': "export { VALUE } from './data.js';\n", 'tests/q.test.mjs': chk("import { VALUE } from '../src/h.mts';") });
  const map = mapOf(r);
  assert.deepEqual(map.testsFor['src/data.ts'], ['tests/p.test.ts', 'tests/q.test.mjs']);
  assert.deepEqual(map.dynamic, [], 'nothing unresolved');
  a = M.affectedTests(map, [ch('src/data.ts')]);
  assert.deepEqual(a, { all: false, tests: ['tests/p.test.ts', 'tests/q.test.mjs'], why: null });
});

test('plain declared dependencies, builtins and data files do not turn the selection into all', (t) => {
  const r = repoOf(t, { 'package.json': PKG, 'src/data.mjs': "export const VALUE = 'one';\n", 'src/cfg.json': '{}\n',
    'tests/good.test.mjs': "import fs from 'node:fs';\nimport { readFile } from 'fs/promises';\nimport pad from 'left-pad';\nimport real from '@scope/real/sub';\nimport cfg from '../src/cfg.json' with { type: 'json' };\nimport { VALUE } from '../src/data.mjs';\n" });
  const map = mapOf(r);
  assert.deepEqual(map.dynamic, []);
  assert.deepEqual(M.affectedTests(map, [ch('src/data.mjs')]), { all: false, tests: ['tests/good.test.mjs'], why: null });
});

test('the unresolved-dependency flags are on the importing file (dynamic), the unparsed intermediate sends its tests to the always set', (t) => {
  const r = repoOf(t, { 'src/data.mjs': "export const VALUE = 'one';\n", 'src/comp.vue': '<script></script>\n', 'src/x.mjs': "import '#nope';\nimport './comp.vue';\n",
    'tests/a.test.mjs': "import '../src/x.mjs';\n", 'tests/b.test.mjs': "import '../src/comp.vue';\n", 'tests/c.test.mjs': "import '../src/data.mjs';\n" });
  const map = mapOf(r);
  assert.deepEqual(map.dynamic, ['src/x.mjs', 'tests/b.test.mjs']);
  assert.deepEqual(map.testsFor['src/data.mjs'], ['tests/a.test.mjs', 'tests/b.test.mjs', 'tests/c.test.mjs']);
});

// ---- support files under tests/ (review I2) -----------------------------------------------------------------------------------------------
test('a changed non-test-shaped support file nothing imports answers all; test-shaped and imported helpers narrow', (t) => {
  const r = repoOf(t, { 'src/a.mjs': 'export const a = 1;\n', 'tests/setup.mjs': 'globalThis.LOCALE = "en";\n', 'tests/helpers.mjs': "export const h = 1;\n",
    'tests/a.test.mjs': "import '../src/a.mjs';\nimport { h } from './helpers.mjs';\n", 'tests/b.test.mjs': "import '../src/a.mjs';\n" });
  const map = mapOf(r);
  const s = M.affectedTests(map, [ch('tests/setup.mjs')]);
  assert.equal(s.all, true); assert.ok(s.why.length > 0);
  assert.deepEqual(M.affectedTests(map, [ch('tests/a.test.mjs')]), { all: false, tests: ['tests/a.test.mjs'], why: null });
  assert.deepEqual(M.affectedTests(map, [ch('tests/helpers.mjs')]).tests, ['tests/a.test.mjs', 'tests/helpers.mjs']);
});

// ---- the harness: environment, CLI, base failures (review I3, M4, M5, M7) -------------------------------------------------------------------
test('harness ignores GIT_DIR/GIT_INDEX_FILE of the caller: another repository is left untouched', (t) => {
  const victim = repoOf(t, { 'x.txt': 'x\n' });
  const head = sh(victim.dir, ['rev-parse', 'HEAD']);
  const before = sh(victim.dir, ['status', '--porcelain']) + sh(victim.dir, ['count-objects', '-v']);
  const r = spawnSync(process.execPath, [AFFECTED_CLI, '--only', 'a01-format-via-barrel', '--json'], { encoding: 'utf8', timeout: 120000,
    env: { ...process.env, GIT_DIR: path.join(victim.dir, '.git'), GIT_WORK_TREE: victim.dir, GIT_INDEX_FILE: path.join(victim.dir, '.git', 'index') } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(sh(victim.dir, ['rev-parse', 'HEAD']), head);
  assert.equal(sh(victim.dir, ['log', '--oneline']).split('\n').length, 1);
  assert.equal(sh(victim.dir, ['status', '--porcelain']) + sh(victim.dir, ['count-objects', '-v']), before);
});

// Fix wave m6: the harness's git calls never run hooks or sign commits, whatever the caller's config says.
test('harness git argv disables hooks and commit signing on every call', () => {
  assert.deepEqual(H.gitArgv(['commit', '-q', '-m', 'x']).slice(0, 4), ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false']);
  assert.deepEqual(H.gitArgv(['status']).slice(4), ['status']);
});
test('harness: a hooks dir from the caller\'s global config (HOME, XDG, GIT_CONFIG_GLOBAL) never runs: no canary', (t) => {
  const root = fs.realpathSync(tmpDir('affected-hooks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hooks = path.join(root, 'hooks'); fs.mkdirSync(hooks);
  const canary = path.join(root, 'canary');
  for (const h of ['pre-commit', 'post-commit', 'commit-msg', 'post-checkout', 'reference-transaction', 'pre-applypatch', 'post-index-change']) {
    fs.writeFileSync(path.join(hooks, h), `#!/bin/sh\necho ${h} >> '${canary}'\n`, { mode: 0o755 });
  }
  const cfg = `[core]\n\thooksPath = ${hooks}\n[init]\n\ttemplateDir = ${root}/tpl\n`;
  fs.mkdirSync(path.join(root, 'tpl', 'hooks'), { recursive: true }); fs.copyFileSync(path.join(hooks, 'post-commit'), path.join(root, 'tpl', 'hooks', 'post-commit')); fs.chmodSync(path.join(root, 'tpl', 'hooks', 'post-commit'), 0o755);
  const home = path.join(root, 'home'); fs.mkdirSync(path.join(home, '.config', 'git'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gitconfig'), cfg); fs.writeFileSync(path.join(home, '.config', 'git', 'config'), cfg);
  const r = spawnSync(process.execPath, [AFFECTED_CLI, '--only', 'a01-format-via-barrel', '--json'], { encoding: 'utf8', timeout: 120000,
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_TEMPLATE_DIR: path.join(root, 'tpl') } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fs.existsSync(canary), false, fs.existsSync(canary) ? fs.readFileSync(canary, 'utf8') : '');
});

test('harness: the CLI runs through a symlinked path; an unknown --only id exits 2; a patch outside the cases dir is an error', (t) => {
  const root = fs.realpathSync(tmpDir('affected-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const link = path.join(root, 'link'); fs.symlinkSync(path.dirname(AFFECTED_CLI), link);
  const viaLink = spawnSync(process.execPath, [path.join(link, 'affected.mjs'), '--only', 'a06-test-only'], { encoding: 'utf8', timeout: 120000 });
  assert.equal(viaLink.status, 0, viaLink.stdout + viaLink.stderr);
  assert.match(viaLink.stdout, /^misses: 0$/m);
  const unknown = spawnSync(process.execPath, [AFFECTED_CLI, '--only', 'nope'], { encoding: 'utf8', timeout: 60000 });
  assert.equal(unknown.status, 2); assert.match(unknown.stderr, /nope/);
  const cases = path.join(root, 'cases'); fs.mkdirSync(cases);
  fs.writeFileSync(path.join(root, 'outside.patch'), 'x');
  fs.writeFileSync(path.join(cases, 'cases.json'), JSON.stringify({ cases: [{ id: 'o01', patch: '../outside.patch' }] }));
  const out = spawnSync(process.execPath, [AFFECTED_CLI, '--app', APP, '--cases-dir', cases], { encoding: 'utf8', timeout: 60000 });
  assert.equal(out.status, 1); assert.match(out.stdout, /^errors: 1$/m); assert.match(out.stdout, /outside/);
});

test('harness: tests failing at base are base_failing and never misses', (t) => {
  const root = fs.realpathSync(tmpDir('affected-base-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'app'); fs.mkdirSync(path.join(app, 'src'), { recursive: true }); fs.mkdirSync(path.join(app, 'tests'));
  fs.writeFileSync(path.join(app, 'package.json'), '{ "name": "b", "private": true, "type": "module" }\n');
  fs.writeFileSync(path.join(app, 'src', 'a.mjs'), 'export const A = 1;\n');
  fs.writeFileSync(path.join(app, 'tests', 'ok.test.mjs'), "import test from 'node:test';\nimport '../src/a.mjs';\ntest('ok', () => {});\n");
  fs.writeFileSync(path.join(app, 'tests', 'red.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('red', () => { assert.equal(1, 2); });\n");
  const cases = path.join(root, 'cases'); fs.mkdirSync(cases);
  const edit = path.join(root, 'edit'); fs.cpSync(app, edit, { recursive: true });
  sh(root, ['init', '-q', '-b', 'main', edit]); sh(edit, ['add', '-A']); sh(edit, ['commit', '-q', '-m', 'base']);
  fs.writeFileSync(path.join(edit, 'src', 'a.mjs'), 'export const A = 2;\n');
  fs.writeFileSync(path.join(cases, 'c.patch'), sh(edit, ['diff']) + '\n');
  fs.writeFileSync(path.join(cases, 'cases.json'), JSON.stringify({ cases: [{ id: 'c01', patch: 'c.patch' }] }));
  const res = H.runAffected({ appDir: app, casesDir: cases });
  assert.equal(res.misses, 0);
  assert.deepEqual(res.cases[0].base_failing, ['tests/red.test.mjs']);
  assert.deepEqual(res.cases[0].failing, ['tests/red.test.mjs']);
  assert.equal(res.base_failing, 1);
  const cli = spawnSync(process.execPath, [AFFECTED_CLI, '--app', app, '--cases-dir', cases], { encoding: 'utf8', timeout: 60000 });
  assert.equal(cli.status, 0, cli.stdout); assert.match(cli.stdout, /^base_failing: 1$/m);
});

// ---- round 2 -------------------------------------------------------------------------------------------------------------------------------
Object.assign(UNSEEN, {
  'import.meta.resolve': { 'tests/p.test.mjs': chk("import fs from 'node:fs';\nconst VALUE = /'(\\w+)'/.exec(fs.readFileSync(new URL(import.meta.resolve('../src/data.mjs')), 'utf8'))[1];") },
  'require.resolve (CJS test)': { 'tests/p.test.cjs': "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst fs = require('node:fs');\nconst VALUE = /'(\\w+)'/.exec(fs.readFileSync(require.resolve('../src/data.mjs'), 'utf8'))[1];\ntest('p', () => { assert.equal(VALUE, 'one'); });\n" },
  'comment between from and the path': { 'tests/p.test.mjs': chk("import { VALUE } from /* c */ '../src/data.mjs';") },
  'a line that opens with */ then imports': { 'tests/p.test.mjs': chk("/**\n * doc\n */ import { VALUE } from '../src/data.mjs';") },
  'a JSDoc line closing then code': { 'tests/p.test.mjs': chk("/*\n * doc */ import { VALUE } from '../src/data.mjs';") },
  'CR-only line endings': { 'tests/p.test.mjs': '// header\r' + chk("import { VALUE } from '../src/data.mjs';").replace(/\n/g, '\r') },
});
for (const name of ['import.meta.resolve', 'require.resolve (CJS test)', 'comment between from and the path', 'a line that opens with */ then imports', 'a JSDoc line closing then code', 'CR-only line endings']) {
  test(`fails closed (round 2): ${name}`, (t) => {
    const { a, ok } = covers(t, UNSEEN[name], name.startsWith('require') ? 'tests/p.test.cjs' : 'tests/p.test.mjs');
    assert.ok(ok, JSON.stringify(a));
  });
}

test('setup files: whatever a support file under tests/ reaches has no testsFor entry (answers all), imported helpers still narrow', (t) => {
  const r = repoOf(t, { 'src/polyfill.mjs': 'globalThis.LOCALE = "en";\n', 'src/a.mjs': 'export const a = () => globalThis.LOCALE;\n', 'tests/locale.mjs': "export const L = 'en';\n",
    'tests/setup.mjs': "import '../src/polyfill.mjs';\nimport './locale.mjs';\n", 'tests/helpers.mjs': 'export const h = 1;\n',
    'tests/a.test.mjs': "import { a } from '../src/a.mjs';\nimport './helpers.mjs';\n", 'tests/b.test.mjs': "import '../src/a.mjs';\n" });
  const map = mapOf(r);
  for (const f of ['tests/setup.mjs', 'src/polyfill.mjs', 'tests/locale.mjs']) { assert.ok(!Object.hasOwn(map.testsFor, f), `${f} has no entry`); assert.equal(M.affectedTests(map, [ch(f)]).all, true, f); }
  assert.deepEqual(M.affectedTests(map, [ch('src/a.mjs')]), { all: false, tests: ['tests/a.test.mjs', 'tests/b.test.mjs'], why: null });
  assert.deepEqual(M.affectedTests(map, [ch('tests/helpers.mjs')]).tests, ['tests/a.test.mjs', 'tests/helpers.mjs']);
});

test('setup files, real failure: a polyfill loaded only by a setup file is never silently skipped', (t) => {
  const root = fs.realpathSync(tmpDir('affected-setup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'app'); fs.mkdirSync(path.join(app, 'src'), { recursive: true }); fs.mkdirSync(path.join(app, 'tests'));
  fs.writeFileSync(path.join(app, 'package.json'), '{ "name": "s", "private": true, "type": "module" }\n');
  fs.writeFileSync(path.join(app, 'src', 'polyfill.mjs'), "globalThis.LOCALE = 'en';\n");
  fs.writeFileSync(path.join(app, 'src', 'a.mjs'), 'export const a = () => globalThis.LOCALE;\n');
  fs.writeFileSync(path.join(app, 'tests', 'setup.mjs'), "import '../src/polyfill.mjs';\n");
  fs.writeFileSync(path.join(app, 'tests', 'a.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { a } from '../src/a.mjs';\nawait import(new URL('./setup.mjs', import.meta.url).href); // stands in for --import / setupFiles: no static edge\ntest('a', () => { assert.equal(a(), 'en'); });\n");
  const edit = path.join(root, 'edit'); fs.cpSync(app, edit, { recursive: true });
  sh(root, ['init', '-q', '-b', 'main', edit]); sh(edit, ['add', '-A']); sh(edit, ['commit', '-q', '-m', 'base']);
  fs.writeFileSync(path.join(edit, 'src', 'polyfill.mjs'), "globalThis.LOCALE = 'fr';\n");
  const cases = path.join(root, 'cases'); fs.mkdirSync(cases);
  fs.writeFileSync(path.join(cases, 's.patch'), sh(edit, ['diff']) + '\n');
  fs.writeFileSync(path.join(cases, 'cases.json'), JSON.stringify({ cases: [{ id: 's01', patch: 's.patch' }] }));
  const res = H.runAffected({ appDir: app, casesDir: cases });
  assert.equal(res.misses, 0); assert.equal(res.errors, 0);
  assert.deepEqual(res.cases[0].failing, ['tests/a.test.mjs']);
  assert.equal(res.cases[0].all, true, 'no entry for the polyfill: all');
});

test('nearest package.json: a monorepo package narrows on its own declared deps; undeclared or workspace names stay dynamic', (t) => {
  const r = repoOf(t, {
    'package.json': '{ "name": "mono", "private": true, "workspaces": ["packages/*"], "devDependencies": { "@acme/lib": "1.0.0" } }\n',
    'packages/app/package.json': '{ "name": "@acme/app", "dependencies": { "react": "18.0.0" } }\n',
    'packages/lib/package.json': '{ "name": "@acme/lib" }\n',
    'packages/lib/src/l.mjs': 'export const l = 1;\n',
    'packages/app/src/x.mjs': "import react from 'react';\nexport const x = react;\n",
    'packages/app/tests/x.test.mjs': "import '../src/x.mjs';\n",
    'packages/other/package.json': '{ "name": "@acme/other" }\n',
    'packages/other/src/y.mjs': "import react from 'react';\nexport const y = react;\n",
    'packages/other/tests/y.test.mjs': "import '../src/y.mjs';\n",
    'packages/app/tests/lib.test.mjs': "import '@acme/lib';\n",
  });
  const map = mapOf(r);
  assert.deepEqual(map.dynamic, ['packages/app/tests/lib.test.mjs', 'packages/other/src/y.mjs'].sort());
  assert.deepEqual(M.affectedTests(map, [ch('packages/app/src/x.mjs')]).tests, ['packages/app/tests/lib.test.mjs', 'packages/app/tests/x.test.mjs', 'packages/other/tests/y.test.mjs']);
  assert.ok(!map.dynamic.includes('packages/app/src/x.mjs'), 'react is declared in packages/app/package.json');
});

test('one import.meta.url test does not erase narrowing of ordinary source changes', (t) => {
  const r = repoOf(t, { 'src/a.mjs': 'export const a = 1;\n', 'src/b.mjs': 'export const b = 1;\n', 'src/c.mjs': 'export const c = 1;\n',
    'tests/a.test.mjs': "import '../src/a.mjs';\n", 'tests/b.test.mjs': "import '../src/b.mjs';\n",
    'tests/loc.test.mjs': "import fs from 'node:fs';\nexport const css = fs.readFileSync(new URL('../x.css', import.meta.url));\n", 'x.css': 'a{}\n' });
  const map = mapOf(r);
  assert.deepEqual(map.dynamic, ['tests/loc.test.mjs']);
  assert.deepEqual(M.affectedTests(map, [ch('src/a.mjs')]), { all: false, tests: ['tests/a.test.mjs', 'tests/loc.test.mjs'], why: null });
  assert.deepEqual(M.affectedTests(map, [ch('src/b.mjs')]).tests, ['tests/b.test.mjs', 'tests/loc.test.mjs']);
  assert.equal(M.affectedTests(map, [ch('x.css')]).all, true);
});

test('harness: test children see none of the caller environment (canary), and a symlinked patch inside the cases dir is refused', (t) => {
  const root = fs.realpathSync(tmpDir('affected-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'app'); fs.mkdirSync(path.join(app, 'src'), { recursive: true }); fs.mkdirSync(path.join(app, 'tests'));
  fs.writeFileSync(path.join(app, 'package.json'), '{ "name": "e", "private": true, "type": "module" }\n');
  fs.writeFileSync(path.join(app, 'src', 'a.mjs'), 'export const A = 1;\n');
  fs.writeFileSync(path.join(app, 'tests', 'env.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport '../src/a.mjs';\ntest('env', () => { assert.equal(process.env.AFFECTED_CANARY, undefined); assert.equal(process.env.NODE_OPTIONS, undefined); assert.equal(process.env.GIT_DIR, undefined); });\n");
  const cases = path.join(root, 'cases'); fs.mkdirSync(cases);
  const edit = path.join(root, 'edit'); fs.cpSync(app, edit, { recursive: true });
  sh(root, ['init', '-q', '-b', 'main', edit]); sh(edit, ['add', '-A']); sh(edit, ['commit', '-q', '-m', 'base']);
  fs.writeFileSync(path.join(edit, 'src', 'a.mjs'), 'export const A = 2;\n');
  const patchText = sh(edit, ['diff']) + '\n';
  fs.writeFileSync(path.join(cases, 'e.patch'), patchText);
  fs.writeFileSync(path.join(root, 'outside.patch'), patchText); fs.symlinkSync(path.join(root, 'outside.patch'), path.join(cases, 'link.patch'));
  fs.writeFileSync(path.join(cases, 'cases.json'), JSON.stringify({ cases: [{ id: 'e01', patch: 'e.patch' }, { id: 'e02', patch: 'link.patch' }] }));
  const keep = { c: process.env.AFFECTED_CANARY, g: process.env.GIT_DIR };
  process.env.AFFECTED_CANARY = 'visible';
  let res;
  try { res = H.runAffected({ appDir: app, casesDir: cases }); } finally { if (keep.c === undefined) delete process.env.AFFECTED_CANARY; else process.env.AFFECTED_CANARY = keep.c; }
  assert.deepEqual(res.cases[0].base_failing, []); assert.deepEqual(res.cases[0].failing, []);
  assert.match(res.cases[1].error, /outside/); assert.equal(res.errors, 1);
});

// ---- round 3 -------------------------------------------------------------------------------------------------------------------------------
const XSRC = "export const X = 1;\n";
const LOADS = (rel) => `const m = await import(new URL('${rel}', import.meta.url).href);\nexport const X = m.X;\n`;
function dynProbe(t, extra, wanted, config = CONFIG) {
  const r = repoOf(t, { 'src/x.mjs': XSRC, 'tests/a.test.mjs': "import '../src/x.mjs';\n", ...extra });
  const map = M.buildRepoMap({ git: r.git, sha: r.sha, config, profile: null });
  const a = M.affectedTests(map, [ch('src/x.mjs')]);
  return { a, ok: a.all || a.tests.includes(wanted) };
}
const DYN_ROOTS = {
  'Jest src/__tests__/dyn.mjs': ['src/__tests__/dyn.mjs', { 'src/__tests__/dyn.mjs': LOADS('../x.mjs') }],
  'node default name tests/test-dyn.mjs': ['tests/test-dyn.mjs', { 'tests/test-dyn.mjs': LOADS('../src/x.mjs') }],
  'tests/login.e2e.mjs': ['tests/login.e2e.mjs', { 'tests/login.e2e.mjs': LOADS('../src/x.mjs') }],
  'dynamic --import setup file': ['tests/setup.mjs', { 'tests/setup.mjs': LOADS('../src/x.mjs') + 'globalThis.READY = true;\n', 'tests/b.test.mjs': "import '../src/x.mjs';\n" }],
  'aggregator importing a dynamic .test file': ['tests/dyn.test.mjs', { 'tests/dyn.test.mjs': LOADS('../src/x.mjs'), 'tests/smoke.mjs': "import './dyn.test.mjs';\n" }],
};
for (const [name, [wanted, extra]] of Object.entries(DYN_ROOTS)) {
  test(`dynamic file classified as a setup root or reached only from one is never dropped: ${name}`, (t) => {
    const { a, ok } = dynProbe(t, extra, wanted);
    assert.ok(ok, JSON.stringify(a));
  });
}
test('dynamic file in a custom test_globs location is never dropped', (t) => {
  const cfg = { features_dir: '.product/features', verification: { test_globs: ['e2e/*.mjs'] } };
  const { a, ok } = dynProbe(t, { 'e2e/login.mjs': LOADS('../src/x.mjs') }, 'e2e/login.mjs', cfg);
  assert.ok(ok, JSON.stringify(a));
});
test('controls: a dynamic test-shaped test with no setup root still narrows and is selected', (t) => {
  const r = repoOf(t, { 'src/x.mjs': XSRC, 'src/y.mjs': 'export const y = 1;\n', 'tests/a.test.mjs': "import '../src/x.mjs';\n", 'tests/y.test.mjs': "import '../src/y.mjs';\n", 'tests/dyn.test.mjs': LOADS('../src/x.mjs') });
  const map = mapOf(r);
  assert.deepEqual(M.affectedTests(map, [ch('src/x.mjs')]), { all: false, tests: ['tests/a.test.mjs', 'tests/dyn.test.mjs'], why: null });
  assert.deepEqual(M.affectedTests(map, [ch('src/y.mjs')]).tests, ['tests/dyn.test.mjs', 'tests/y.test.mjs']);
});

test('a dynamic setup file through the real harness: the failing setup file is never skipped', (t) => {
  const root = fs.realpathSync(tmpDir('affected-dynsetup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'app'); fs.mkdirSync(path.join(app, 'src'), { recursive: true }); fs.mkdirSync(path.join(app, 'tests'));
  fs.writeFileSync(path.join(app, 'package.json'), '{ "name": "d", "private": true, "type": "module" }\n');
  fs.writeFileSync(path.join(app, 'src', 'x.mjs'), 'export const X = 1;\n');
  fs.writeFileSync(path.join(app, 'tests', 'a.test.mjs'), "import test from 'node:test';\nimport '../src/x.mjs';\ntest('a', () => {});\n");
  fs.writeFileSync(path.join(app, 'tests', 'setup.mjs'), "const m = await import(new URL('../src/x.mjs', import.meta.url).href);\nif (m.X !== 1) throw new Error('setup failed');\n");
  const edit = path.join(root, 'edit'); fs.cpSync(app, edit, { recursive: true });
  sh(root, ['init', '-q', '-b', 'main', edit]); sh(edit, ['add', '-A']); sh(edit, ['commit', '-q', '-m', 'base']);
  fs.writeFileSync(path.join(edit, 'src', 'x.mjs'), 'export const X = 2;\n');
  const cases = path.join(root, 'cases'); fs.mkdirSync(cases);
  fs.writeFileSync(path.join(cases, 'd.patch'), sh(edit, ['diff']) + '\n');
  fs.writeFileSync(path.join(cases, 'cases.json'), JSON.stringify({ cases: [{ id: 'd01', patch: 'd.patch' }] }));
  const res = H.runAffected({ appDir: app, casesDir: cases });
  assert.equal(res.errors, 0); assert.equal(res.misses, 0);
  assert.deepEqual(res.cases[0].failing, ['tests/setup.mjs']);
  assert.equal(res.cases[0].all, true);
});

test('U+2028 and U+2029 line breaks mark the file dynamic', (t) => {
  for (const sep of ['\u2028', '\u2029']) {
    const { a, ok } = covers(t, { 'tests/p.test.mjs': chk(`// header${sep}import { VALUE } from '../src/data.mjs';`) });
    assert.ok(ok, JSON.stringify(a));
    assert.equal(M.parseModule(`// h${sep}import x from './a.mjs';`).dynamic, true);
  }
});

test('an unreadable or oversized nested package.json makes every bare import undeclared (fail closed)', (t) => {
  for (const bad of ['{ not json', JSON.stringify({ name: 'big', pad: 'x'.repeat(300000) }), '[1]']) {
    const r = repoOf(t, { 'package.json': '{ "name": "r", "dependencies": { "left-pad": "1.0.0" } }\n', 'packages/x/package.json': bad, 'src/x.mjs': "import pad from 'left-pad';\nexport default pad;\n", 'tests/x.test.mjs': "import '../src/x.mjs';\n" });
    assert.deepEqual(mapOf(r).dynamic, ['src/x.mjs'], bad.slice(0, 12));
  }
  const ok = repoOf(t, { 'package.json': '{ "name": "r", "dependencies": { "left-pad": "1.0.0" } }\n', 'packages/x/package.json': '{ "name": "x" }\n', 'src/x.mjs': "import pad from 'left-pad';\nexport default pad;\n", 'tests/x.test.mjs': "import '../src/x.mjs';\n" });
  assert.deepEqual(mapOf(ok).dynamic, []);
});
