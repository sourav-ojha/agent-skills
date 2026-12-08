// project profile drift: driftCheck compares the committed profile on origin/<base> (front-matter source hashes, Commands, CI jobs)
// with the repository now; `adopt <repo> --check` prints it (exit 2 on drift) and `deliver init` warns once, never dying.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { REPO, tmpDir } from './helpers.mjs';

const SCRIPTS = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts');
const C = await import(pathToFileURL(path.join(SCRIPTS, 'lib', 'adoptcheck.mjs')).href);
const ADOPT = path.join(SCRIPTS, 'adopt.mjs');
const DELIVER = path.join(SCRIPTS, 'deliver.mjs');
const FAKE_GH = path.join(REPO, 'tests', 'validation', 'fixtures-gh', 'gh.mjs');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const RULES = '# Rules\n\n1. Routes call services only.\n';
const PKG = JSON.stringify({ name: 'x', private: true, scripts: { test: 'node --test', lint: 'eslint .' } }, null, 2);
const WF = 'name: ci\non:\n  pull_request:\njobs:\n  unit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n';

const fileLine = (f) => `  - file: ${/^[A-Za-z0-9_./@+-]+$/.test(f) ? f : `"${f}"`}`;
function profile(docs, { commands = ['- Run the tests with `npm test` and lint with `npm run lint` (inferred: package.json scripts)'], body = [] } = {}) {
  const fm = ['---', `commit: ${'b'.repeat(40)}`];
  if (docs.length) { fm.push('docs:'); for (const [f, h] of docs) fm.push(fileLine(f), `    sha256: ${h}`); } else fm.push('docs: []');
  fm.push('skipped: []', '---');
  return [...fm, '# Project profile', '', '## Commands', '', ...commands, '', ...body, '## Layout', '', '## Layering rules', '', '## Security invariants', '',
    '## Conventions', '', '## Docs to read', '', '## Local skills', ''].join('\n');
}

const sh = (cwd, ...a) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
// Untrimmed, like gitSafe: { code, out, err }.
const gitIn = (cwd) => (...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8' }); return { code: r.status ?? 1, out: r.stdout || '', err: r.stderr || '' }; };

// A clone whose origin/main holds `files` (path -> text); returns helpers to change and push.
function repo(t, files) {
  const root = fs.realpathSync(tmpDir('adopt-drift-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git'), dir = path.join(root, 'repo');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, dir);
  sh(dir, 'checkout', '-q', '-b', 'main');
  const put = (fs2) => {
    for (const [p, v] of Object.entries(fs2)) {
      const abs = path.join(dir, p);
      if (v === null) fs.rmSync(abs, { force: true });
      else { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, v); }
    }
    sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '--allow-empty', '-m', 'x'); sh(dir, 'push', '-q', '-u', 'origin', 'main');
  };
  put(files);
  return { root, dir, put, git: gitIn(dir) };
}
const base = (t, extra = {}) => repo(t, { 'AI_RULES.md': RULES, 'package.json': PKG, '.factory/project.md': profile([['AI_RULES.md', sha(RULES)]]), ...extra });
const kinds = (d) => d.drift.map((x) => x.kind).sort();

test('driftCheck: no profile on origin/<base> gives profile:false', (t) => {
  const r = repo(t, { 'AI_RULES.md': RULES, 'package.json': PKG });
  assert.deepEqual(C.driftCheck({ git: r.git, base: 'main', root: r.dir }), { profile: false, drift: [], problems: [] });
});

test('driftCheck: a fresh profile has no drift', (t) => {
  const r = base(t);
  const d = C.driftCheck({ git: r.git, base: 'main', root: r.dir });
  assert.equal(d.profile, true);
  assert.deepEqual(d.drift, [], JSON.stringify(d));
});

test('driftCheck: a rule document changed after profiling gives doc-changed', (t) => {
  const r = base(t);
  r.put({ 'AI_RULES.md': `${RULES}2. New rule.\n` });
  const d = C.driftCheck({ git: r.git, base: 'main', root: r.dir });
  assert.deepEqual(kinds(d), ['doc-changed']);
  assert.match(d.drift[0].detail, /AI_RULES\.md/);
});

test('driftCheck: the change is read from origin/<base>, not the worktree', (t) => {
  const r = base(t);
  fs.writeFileSync(path.join(r.dir, 'AI_RULES.md'), 'edited locally, not pushed\n');
  assert.deepEqual(C.driftCheck({ git: r.git, base: 'main', root: r.dir }).drift, []);
});

test('driftCheck: a removed rule document gives doc-removed', (t) => {
  const r = base(t);
  r.put({ 'AI_RULES.md': null });
  const d = C.driftCheck({ git: r.git, base: 'main', root: r.dir });
  assert.deepEqual(kinds(d), ['doc-removed']);
  assert.match(d.drift[0].detail, /AI_RULES\.md/);
});

test('driftCheck: a script named in Commands that package.json no longer has gives script-renamed', (t) => {
  const r = base(t);
  r.put({ 'package.json': JSON.stringify({ name: 'x', scripts: { test: 'node --test', 'lint:all': 'eslint .' } }) });
  const d = C.driftCheck({ git: r.git, base: 'main', root: r.dir });
  assert.deepEqual(kinds(d), ['script-renamed']);
  assert.match(d.drift[0].detail, /lint/);
});

test('driftCheck: a CI job the profile does not name, when it names CI jobs, gives ci-job-added', (t) => {
  const r = base(t, { '.github/workflows/ci.yml': WF, '.factory/project.md': profile([['AI_RULES.md', sha(RULES)]], { body: ['- CI runs the unit job (inferred: .github/workflows/ci.yml)', ''] }) });
  assert.deepEqual(C.driftCheck({ git: r.git, base: 'main', root: r.dir }).drift, []);
  r.put({ '.github/workflows/ci.yml': `${WF}  e2e:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n` });
  const d = C.driftCheck({ git: r.git, base: 'main', root: r.dir });
  assert.deepEqual(kinds(d), ['ci-job-added']);
  assert.match(d.drift[0].detail, /e2e/);
});

test('driftCheck: a quoted front-matter file name is read and compared', (t) => {
  const name = 'docs/team rules.md';
  const r = base(t, { [name]: RULES, '.factory/project.md': profile([['AI_RULES.md', sha(RULES)], [name, sha(RULES)]]) });
  assert.deepEqual(C.driftCheck({ git: r.git, base: 'main', root: r.dir }).drift, []);
  r.put({ [name]: 'changed\n' });
  const d = C.driftCheck({ git: r.git, base: 'main', root: r.dir });
  assert.deepEqual(kinds(d), ['doc-changed']);
  assert.match(d.drift[0].detail, /team rules\.md/);
});

test('driftCheck: malformed or missing front matter is flagged as drift, never thrown', (t) => {
  for (const text of [
    '# no front matter\n\n## Commands\n',
    '---\ncommit: zz\ndocs: []\nskipped: []\n---\n# x\n',
    '---\ncommit: null\ndocs:\n  - file: AI_RULES.md\nskipped: []\n---\n',
    '---\ncommit: null\ndocs: []\n',
    `---\ncommit: null\ndocs:\n  - file: "bad"name"\n    sha256: ${'0'.repeat(64)}\nskipped: []\n---\n`,
  ]) {
    const r = base(t, { '.factory/project.md': text });
    let d;
    assert.doesNotThrow(() => { d = C.driftCheck({ git: r.git, base: 'main', root: r.dir }); });
    assert.equal(d.profile, true);
    assert.equal(d.drift.length >= 1, true, text);
    assert.ok(d.drift.some((x) => x.kind === 'doc-changed' && /front matter/.test(x.detail)), JSON.stringify(d));
  }
});

test('driftCheck: a failing or throwing git never throws', () => {
  const d1 = C.driftCheck({ git: () => { throw new Error('boom'); }, base: 'main', root: '/nonexistent' });
  assert.equal(d1.profile, false); assert.ok(d1.problems.length >= 1);
  const d2 = C.driftCheck({ git: () => ({ code: 128, out: '', err: 'fatal' }), base: 'main', root: '/nonexistent' });
  assert.equal(d2.profile, false); assert.ok(d2.problems.length >= 1);
  const d3 = C.driftCheck({ git: () => ({ code: 0, out: '', err: '' }), base: '../x', root: '/nonexistent' });
  assert.equal(d3.profile, false);
});

// ---- adopt --check -------------------------------------------------------------------------------------------------------
const BIN = tmpDir('adopt-drift-bin-');
fs.writeFileSync(path.join(BIN, 'gh'), '#!/bin/sh\necho "HTTP 404 Not Found" >&2\nexit 1\n', { mode: 0o755 });
const adopt = (args) => { const r = spawnSync('node', [ADOPT, ...args], { encoding: 'utf8', env: { ...process.env, SKILL_RUNLOG: 'off', PATH: `${BIN}:${process.env.PATH}` } }); return { code: r.status, out: r.stdout, err: r.stderr }; };
const listing = (dir) => spawnSync('git', ['status', '--porcelain', '--ignored'], { cwd: dir, encoding: 'utf8' }).stdout;

test('adopt --check: exit 0 with no drift, 2 with drift (listed), 0 with a message when there is no profile; writes nothing', (t) => {
  const r = base(t);
  const before = listing(r.dir);
  const ok = adopt([r.dir, '--check', '--base', 'main']);
  assert.equal(ok.code, 0, ok.out + ok.err);
  assert.match(ok.out, /no drift/);
  r.put({ 'AI_RULES.md': `${RULES}2. More.\n` });
  const bad = adopt([r.dir, '--check', '--base', 'main']);
  assert.equal(bad.code, 2, bad.out + bad.err);
  assert.match(bad.out, /doc-changed: .*AI_RULES\.md/);
  const j = adopt([r.dir, '--check', '--base', 'main', '--json']);
  assert.equal(j.code, 2);
  assert.deepEqual(JSON.parse(j.out).drift.map((x) => x.kind), ['doc-changed']);
  assert.equal(listing(r.dir), before, 'adopt --check wrote nothing');
  assert.ok(!fs.existsSync(path.join(r.dir, '.factory-adopt')));
  const none = repo(t, { 'README.md': 'x\n' });
  const n = adopt([none.dir, '--check', '--base', 'main']);
  assert.equal(n.code, 0, n.out + n.err);
  assert.match(n.out, /no project profile/);
});

test('adopt --check: usage errors and redacted output', (t) => {
  const r = base(t);
  assert.equal(adopt(['finish', r.dir, '--check']).code, 2);
  assert.equal(adopt([r.dir, '--check', '--fresh']).code, 2);
  // A CI job id shaped like a token is redacted in the drift detail.
  const tok = `gh${'p'}_${'A1b2C3d4E5'.repeat(4)}`;
  r.put({ '.github/workflows/ci.yml': `${WF}  ${tok}:\n    runs-on: x\n    steps:\n      - run: x\n`, '.factory/project.md': profile([['AI_RULES.md', sha(RULES)]], { body: ['- CI runs the unit job (inferred: .github/workflows/ci.yml)', ''] }) });
  const c = adopt([r.dir, '--check', '--base', 'main']);
  assert.equal(c.code, 2, c.out + c.err);
  assert.ok(!(c.out + c.err).includes(tok), 'a token-shaped name was printed');
  assert.match(c.out, /ci-job-added/);
  const j = adopt([r.dir, '--check', '--base', 'main', '--json']);
  assert.ok(!j.out.includes(tok));
});

// ---- deliver init --------------------------------------------------------------------------------------------------------
function initWith(t, extra) {
  const root = fs.realpathSync(tmpDir('adopt-drift-init-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git'), work = path.join(root, 'work'), bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.copyFileSync(FAKE_GH, path.join(bin, 'gh.mjs'));
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec node "${path.join(bin, 'gh.mjs')}" "$@"\n`, { mode: 0o755 });
  const rw = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_0: 'git@github.com:o/r.git' };
  const env0 = { ...process.env, ...rw };
  const g = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8', env: env0 }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); };
  g(root, 'init', '-q', '--bare', '-b', 'main', origin);
  g(root, 'clone', '-q', origin, work);
  g(work, 'config', 'user.email', 't@x'); g(work, 'config', 'user.name', 't');
  g(work, 'remote', 'set-url', 'origin', 'git@github.com:o/r.git');
  const files = { '.product/features/FEATURE-001.md': '---\ntype: feature-spec\nid: FEATURE-001\nopportunity: OPP-001\nstatus: ready\n---\n# F\n\nbody\n',
    '.product/delivery.json': JSON.stringify({ protected_branches: [] }), 'README.md': 'hi\n', 'AI_RULES.md': RULES, 'package.json': PKG, ...extra };
  for (const [p, v] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(work, p)), { recursive: true }); fs.writeFileSync(path.join(work, p), v); }
  g(work, 'checkout', '-q', '-b', 'main'); g(work, 'add', '-A'); g(work, 'commit', '-q', '-m', 'init'); g(work, 'push', '-q', '-u', 'origin', 'main');
  const state = path.join(root, 'gh-state.json');
  fs.writeFileSync(state, JSON.stringify({ origin, prs: [], calls: [], required: [{ name: 'ci', bucket: 'pass' }], checkQueue: [] }));
  const env = { ...env0, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_GH_STATE: state, SKILL_RUNLOG: 'off', FACTORY_HOME: path.join(root, 'fhome') };
  const r = spawnSync('node', [DELIVER, 'init', '--dir', work], { encoding: 'utf8', env });
  let json; try { json = JSON.parse(r.stdout); } catch { /* not json */ }
  return { code: r.status, err: r.stderr, out: r.stdout, json };
}
const profileWarnings = (r) => (r.json?.warnings || []).filter((w) => /project profile/.test(w));

test('deliver init: a stale profile gives one warning naming the document and exits 0', (t) => {
  const r = initWith(t, { '.factory/project.md': profile([['AI_RULES.md', sha('# older rules\n')]]) });
  assert.equal(r.code, 0, r.err + r.out);
  const w = profileWarnings(r);
  assert.equal(w.length, 1, JSON.stringify(r.json?.warnings));
  assert.match(w[0], /^project profile older than AI_RULES\.md; run adopt --check/);
});

test('deliver init: a fresh profile or no profile gives no profile warning', (t) => {
  const fresh = initWith(t, { '.factory/project.md': profile([['AI_RULES.md', sha(RULES)]]) });
  assert.equal(fresh.code, 0, fresh.err);
  assert.deepEqual(profileWarnings(fresh), []);
  const none = initWith(t, {});
  assert.equal(none.code, 0, none.err);
  assert.deepEqual(profileWarnings(none), []);
});

test('deliver init: a malformed profile gives one warning and never dies', (t) => {
  const r = initWith(t, { '.factory/project.md': '---\ncommit: nope\n' });
  assert.equal(r.code, 0, r.err + r.out);
  const w = profileWarnings(r);
  assert.equal(w.length, 1, JSON.stringify(r.json?.warnings));
  assert.match(w[0], /run adopt --check/);
});
