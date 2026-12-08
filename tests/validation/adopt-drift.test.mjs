// project profile drift: driftCheck compares the committed profile on origin/<base> with origin/<base> now: front-matter source
// hashes (raw committed bytes on both sides), the scripts its Commands name and the CI jobs, both against the front matter's
// recorded `commit:`. `adopt <repo> --check` prints it (exit 2 on drift, 1 when incomplete) and `deliver init` warns once, never dying.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { REPO, FIXTURES, tmpDir } from './helpers.mjs';

const SCRIPTS = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts');
const C = await import(pathToFileURL(path.join(SCRIPTS, 'lib', 'adoptcheck.mjs')).href);
const ADOPT = path.join(SCRIPTS, 'adopt.mjs');
const DELIVER = path.join(SCRIPTS, 'deliver.mjs');
const FAKE_GH = path.join(REPO, 'tests', 'validation', 'fixtures-gh', 'gh.mjs');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const RULES = '# Rules\n\n1. Routes call services only.\n';
const PKG = JSON.stringify({ name: 'x', private: true, scripts: { test: 'node --test', lint: 'eslint .' } }, null, 2);
const WF = 'name: ci\non:\n  pull_request:\njobs:\n  unit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n';
const JOB = (id) => `  ${id}:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n`;

const fileLine = (f) => `  - file: ${/^[A-Za-z0-9_./@+-]+$/.test(f) ? f : `"${f}"`}`;
function profile(docs, { commit = 'null', commands = ['- Run the tests with `npm test` and lint with `npm run lint` (inferred: package.json scripts)'] } = {}) {
  const fm = ['---', `commit: ${commit}`];
  if (docs.length) { fm.push('docs:'); for (const [f, h] of docs) fm.push(fileLine(f), `    sha256: ${h}`); } else fm.push('docs: []');
  fm.push('skipped: []', '---');
  return [...fm, '# Project profile', '', '## Commands', '', ...commands, '', '## Layout', '', '## Layering rules', '', '## Security invariants', '',
    '## Conventions', '', '## Docs to read', '', '## Local skills', ''].join('\n');
}

const sh = (cwd, ...a) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
// Untrimmed, like gitSafe: { code, out, err }.
const gitIn = (cwd) => (...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8' }); return { code: r.status ?? 1, out: r.stdout || '', err: r.stderr || '' }; };

// A clone whose origin/main holds `files` (path -> text|Buffer); returns helpers to change and push.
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
    return sh(dir, 'rev-parse', 'HEAD');
  };
  put(files);
  return { root, dir, put, git: gitIn(dir), head: () => sh(dir, 'rev-parse', 'HEAD') };
}
// Files first, then a profile whose front matter records that commit and the rule document's hash.
function base(t, extra = {}, opts = {}) {
  const r = repo(t, { 'AI_RULES.md': RULES, 'package.json': PKG, ...extra });
  r.put({ '.factory/project.md': profile([['AI_RULES.md', sha(RULES)], ...(opts.docs || [])], { commit: r.head(), ...opts }) });
  return r;
}
const kinds = (d) => d.drift.map((x) => x.kind).sort();
const check = (r) => C.driftCheck({ git: r.git, base: 'main', root: r.dir });

test('driftCheck: no profile on origin/<base> gives profile:false', (t) => {
  const r = repo(t, { 'AI_RULES.md': RULES, 'package.json': PKG });
  assert.deepEqual(check(r), { profile: false, drift: [], problems: [] });
});

test('driftCheck: a fresh profile has no drift and no problems', (t) => {
  const d = check(base(t));
  assert.equal(d.profile, true);
  assert.deepEqual(d.drift, [], JSON.stringify(d));
  assert.deepEqual(d.problems, []);
});

test('driftCheck: a rule document changed after profiling gives doc-changed', (t) => {
  const r = base(t);
  r.put({ 'AI_RULES.md': `${RULES}2. New rule.\n` });
  const d = check(r);
  assert.deepEqual(kinds(d), ['doc-changed']);
  assert.match(d.drift[0].detail, /AI_RULES\.md/);
});

test('driftCheck: everything is read from origin/<base>, never the checkout', (t) => {
  const r = base(t, { '.github/workflows/ci.yml': WF });
  fs.writeFileSync(path.join(r.dir, 'AI_RULES.md'), 'edited locally, not pushed\n');
  fs.writeFileSync(path.join(r.dir, 'package.json'), JSON.stringify({ scripts: { test: 'x' } })); // lint gone locally only
  fs.writeFileSync(path.join(r.dir, 'AGENTS.md'), '# local only\n');
  fs.writeFileSync(path.join(r.dir, '.github/workflows/ci.yml'), WF + JOB('localonly'));
  const d = check(r);
  assert.deepEqual(d.drift, [], JSON.stringify(d));
});

test('driftCheck: a removed rule document gives doc-removed', (t) => {
  const r = base(t);
  r.put({ 'AI_RULES.md': null });
  const d = check(r);
  assert.deepEqual(kinds(d), ['doc-removed']);
  assert.match(d.drift[0].detail, /AI_RULES\.md/);
});

test('driftCheck: a rule document added on origin after profiling gives doc-changed', (t) => {
  const r = base(t);
  r.put({ 'AGENTS.md': '# Agents\n' });
  const d = check(r);
  assert.deepEqual(kinds(d), ['doc-changed']);
  assert.match(d.drift[0].detail, /AGENTS\.md.*does not record/);
});

test('driftCheck: script-renamed only for a script that existed at the recorded commit and is gone now', (t) => {
  const r = base(t, {}, { commands: ['- Tests: `npm test`, lint: `npm run lint`, db: `pnpm prisma migrate dev`, build: `pnpm turbo run build`, web: `npm run dev -w apps/web`, `yarn tsc` (inferred: x)'] });
  assert.deepEqual(check(r).drift, [], 'bin calls and workspace scripts are not drift');
  r.put({ 'package.json': JSON.stringify({ name: 'x', scripts: { test: 'node --test', 'lint:all': 'eslint .' } }) });
  const d = check(r);
  assert.deepEqual(kinds(d), ['script-renamed']);
  assert.match(d.drift[0].detail, /lint/);
});

test('driftCheck: ci-job-added compares the jobs at the recorded commit with origin/<base>', (t) => {
  const r = base(t, { '.github/workflows/ci.yml': WF });
  assert.deepEqual(check(r).drift, []);
  r.put({ '.github/workflows/ci.yml': WF + JOB('e2e'), '.github/workflows/new.yml': WF.replace('unit:', 'deploy:') });
  const d = check(r);
  assert.deepEqual(kinds(d), ['ci-job-added', 'ci-job-added']);
  assert.ok(d.drift.some((x) => /e2e/.test(x.detail)) && d.drift.some((x) => /deploy/.test(x.detail)), JSON.stringify(d));
});

test('driftCheck: no baseline commit (null or not in the clone) skips scripts and CI jobs with a problem', (t) => {
  for (const commit of ['null', 'c'.repeat(40)]) {
    const r = repo(t, { 'AI_RULES.md': RULES, 'package.json': PKG, '.github/workflows/ci.yml': WF });
    r.put({ '.factory/project.md': profile([['AI_RULES.md', sha(RULES)]], { commit }), '.github/workflows/ci.yml': WF + JOB('e2e'), 'package.json': '{}' });
    const d = check(r);
    assert.deepEqual(d.drift, [], JSON.stringify(d));
    assert.ok(d.problems.some((p) => /baseline|commit/.test(p)), JSON.stringify(d));
  }
});

test('driftCheck: a quoted front-matter file name is read and compared', (t) => {
  const name = 'docs/team rules.md';
  const r = base(t, { [name]: RULES }, { docs: [[name, sha(RULES)]] });
  assert.deepEqual(check(r).drift, []);
  r.put({ [name]: 'changed\n' });
  const d = check(r);
  assert.deepEqual(kinds(d), ['doc-changed']);
  assert.match(d.drift[0].detail, /team rules\.md/);
});

test('driftCheck: raw committed bytes are hashed (non-UTF-8 document)', (t) => {
  const latin = Buffer.concat([Buffer.from('# Règles\n\n1. caf'), Buffer.from([0xe9]), Buffer.from('\n')]);
  const r = repo(t, { 'AI_RULES.md': latin, 'package.json': PKG });
  r.put({ '.factory/project.md': profile([['AI_RULES.md', sha(latin)]], { commit: r.head() }) });
  assert.deepEqual(check(r).drift, [], JSON.stringify(check(r)));
});

test('driftCheck: credential-named or path-escaping front-matter names are never read, only flagged', (t) => {
  const env = 'SECRET_VALUE=1\n';
  const r = repo(t, { 'AI_RULES.md': RULES, 'package.json': PKG, '.env': env });
  r.put({ '.factory/project.md': profile([['AI_RULES.md', sha(RULES)], ['.env', sha(env)], ['../outside.md', sha('x')]], { commit: r.head() }) });
  const d = check(r);
  const flagged = d.drift.filter((x) => /cannot be checked/.test(x.detail));
  assert.equal(flagged.length, 2, JSON.stringify(d));
  assert.ok(flagged.some((x) => /\.env/.test(x.detail)));
});

test('driftCheck: malformed or missing front matter is flagged as drift, never thrown', (t) => {
  for (const text of [
    '# no front matter\n\n## Commands\n',
    '---\ncommit: zz\ndocs: []\nskipped: []\n---\n# x\n',
    '---\ncommit: null\ndocs:\n  - file: AI_RULES.md\nskipped: []\n---\n',
    '---\ncommit: null\ndocs: []\n',
    `---\ncommit: null\ndocs:\n  - file: "bad"name"\n    sha256: ${'0'.repeat(64)}\nskipped: []\n---\n`,
  ]) {
    const r = repo(t, { 'AI_RULES.md': RULES, '.factory/project.md': text });
    let d;
    assert.doesNotThrow(() => { d = check(r); });
    assert.equal(d.profile, true);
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

test('safeName: redacts token shapes and strips control, escape and format characters', () => {
  const tok = `gh${'p'}_${'A1b2C3d4E5'.repeat(4)}`;
  const s = C.safeName(`job\u001b]8;;x\u0007${tok}‮\nend`);
  assert.ok(!s.includes(tok));
  assert.ok(!/[\u0000-\u001f\u007f‮]/.test(s), JSON.stringify(s));
  assert.ok(C.safeName('a'.repeat(500)).length <= 83);
});

// ---- adopt --check -------------------------------------------------------------------------------------------------------
const BIN = tmpDir('adopt-drift-bin-');
fs.writeFileSync(path.join(BIN, 'gh'), '#!/bin/sh\necho "HTTP 404 Not Found" >&2\nexit 1\n', { mode: 0o755 });
const adopt = (args, cwd) => { const r = spawnSync('node', [ADOPT, ...args], { cwd, encoding: 'utf8', env: { ...process.env, SKILL_RUNLOG: 'off', PATH: `${BIN}:${process.env.PATH}` } }); return { code: r.status, out: r.stdout, err: r.stderr }; };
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

test('adopt --check: an incomplete check exits 1 and says so; an unreadable repo never claims "no profile"', (t) => {
  const r = repo(t, { 'AI_RULES.md': RULES, 'package.json': PKG });
  r.put({ '.factory/project.md': profile([['AI_RULES.md', sha(RULES)]], { commit: 'd'.repeat(40) }) });
  const c = adopt([r.dir, '--check', '--base', 'main']);
  assert.equal(c.code, 1, c.out + c.err);
  assert.match(c.out + c.err, /incomplete/);
  assert.ok(!/no drift/.test(c.out));
  const plain = fs.realpathSync(tmpDir('adopt-drift-nogit-'));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  const n = adopt([plain, '--check', '--base', 'main']);
  assert.equal(n.code, 1, n.out + n.err);
  assert.ok(!/no project profile/.test(n.out + n.err), n.out + n.err);
  assert.match(n.err, /cannot read/);
});

test('adopt --check: usage errors and redacted output', (t) => {
  const r = base(t, { '.github/workflows/ci.yml': WF });
  assert.equal(adopt(['finish', r.dir, '--check']).code, 2);
  assert.equal(adopt([r.dir, '--check', '--fresh']).code, 2);
  // A CI job id shaped like a token, and one with an escape sequence, are redacted / flattened in the drift detail.
  const tok = `gh${'p'}_${'A1b2C3d4E5'.repeat(4)}`;
  r.put({ '.github/workflows/ci.yml': WF + JOB(tok) + JOB('esc\u001b[31mred') });
  const c = adopt([r.dir, '--check', '--base', 'main']);
  assert.equal(c.code, 2, c.out + c.err);
  assert.ok(!(c.out + c.err).includes(tok), 'a token-shaped name was printed');
  assert.ok(!/\u001b/.test(c.out + c.err));
  assert.match(c.out, /ci-job-added/);
  const j = adopt([r.dir, '--check', '--base', 'main', '--json']);
  assert.ok(!j.out.includes(tok));
});

// ---- end to end: adopt -> finish -> commit -> origin/<base> -> --check ---------------------------------------------------
function adopted(t, { prep = () => {}, commands = ['- Run the tests with `npm test` and lint with `npm run lint` [package.json:6]'] } = {}) {
  const root = fs.realpathSync(tmpDir('adopt-drift-e2e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'repo'), origin = path.join(root, 'origin.git');
  fs.cpSync(path.join(FIXTURES, 'adopt', 'node-app'), dir, { recursive: true });
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.factory-adopt/\n');
  prep(dir);
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'init'); sh(dir, 'remote', 'add', 'origin', origin); sh(dir, 'push', '-q', '-u', 'origin', 'main');
  // a re-checkout applies eol attributes to the worktree (CRLF files on disk, LF blobs)
  for (const f of fs.readdirSync(dir)) if (f.endsWith('.md')) fs.rmSync(path.join(dir, f));
  sh(dir, 'checkout', '--', '.');
  const r1 = adopt([dir, '--base', 'main']);
  assert.equal(r1.code, 0, r1.out + r1.err);
  const out = path.join(dir, '.factory-adopt');
  const sk = JSON.parse(fs.readFileSync(path.join(out, 'rules.skeleton.json'), 'utf8')).rules;
  fs.writeFileSync(path.join(out, 'rules.json'), JSON.stringify(sk.map((x) => ({ id: x.id, class: 'judgement', reason: 'review only' }))));
  const ss = JSON.parse(fs.readFileSync(path.join(out, 'skills.skeleton.json'), 'utf8')).skills;
  fs.writeFileSync(path.join(out, 'skills.json'), JSON.stringify(ss.map((x) => ({ name: x.name, decision: 'leave alone', reason: 'repo-local' }))));
  fs.writeFileSync(path.join(out, 'project.md'), ['# Project profile', '', '## Commands', '', ...commands, '', '## Layout', '', '- Docs live in `docs/` (inferred: the only folder in the checkout)', '',
    '## Layering rules', '', '## Security invariants', '', '## Conventions', '', '- Plain JavaScript modules (inferred: package.json has no bundler)', '',
    '## Docs to read', '', '## Local skills', ''].join('\n'));
  const f = adopt(['finish', dir, '--base', 'main']);
  assert.equal(f.code, 0, f.out + f.err);
  fs.mkdirSync(path.join(dir, '.factory'), { recursive: true });
  fs.copyFileSync(path.join(out, 'project.md'), path.join(dir, '.factory', 'project.md'));
  sh(dir, 'add', '.factory'); sh(dir, 'commit', '-q', '-m', 'profile'); sh(dir, 'push', '-q', 'origin', 'main');
  const push = (files) => {
    for (const [p, v] of Object.entries(files)) fs.writeFileSync(path.join(dir, p), v);
    sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'change'); sh(dir, 'push', '-q', 'origin', 'main');
  };
  return { dir, push, check: (...a) => adopt([dir, '--check', '--base', 'main', ...a]), fm: () => fs.readFileSync(path.join(dir, '.factory', 'project.md'), 'utf8').split('\n---\n')[0] };
}

test('e2e: adopt finish -> commit -> --check exits 0 (plain node-app with CI jobs and bin calls), then drift exits 2', (t) => {
  const a = adopted(t, { commands: ['- Run the tests with `npm test` and lint with `npm run lint` [package.json:6]', '- Migrate with `pnpm prisma migrate dev` and `pnpm turbo run build` (inferred: tooling the readme mentions)'] });
  assert.match(a.fm(), /^commit: [0-9a-f]{40}$/m);
  assert.match(a.fm(), /- file: AI_RULES\.md\n {4}sha256: [0-9a-f]{64}/);
  const c = a.check();
  assert.equal(c.code, 0, c.out + c.err);
  assert.match(c.out, /no drift/);
  a.push({ 'AI_RULES.md': '# Rules\nAlways write tests first.\nNew rule.\n' });
  const d = a.check();
  assert.equal(d.code, 2, d.out + d.err);
  assert.match(d.out, /doc-changed: AI_RULES\.md/);
});

test('e2e: CRLF checkout (eol=crlf) and a non-UTF-8 rule document give no drift right after finish', (t) => {
  const crlf = adopted(t, { prep: (dir) => fs.writeFileSync(path.join(dir, '.gitattributes'), '*.md text eol=crlf\n') });
  assert.ok(fs.readFileSync(path.join(crlf.dir, 'AI_RULES.md'), 'utf8').includes('\r\n'), 'the worktree has CRLF');
  const c1 = crlf.check();
  assert.equal(c1.code, 0, c1.out + c1.err);
  const latin = adopted(t, { prep: (dir) => fs.writeFileSync(path.join(dir, 'AI_RULES.md'), Buffer.concat([Buffer.from('# Rules\nAlways write tests first, caf'), Buffer.from([0xe9]), Buffer.from('.\n')])) });
  const c2 = latin.check();
  assert.equal(c2.code, 0, c2.out + c2.err);
});

test('e2e: a rule document with uncommitted edits at finish is skipped, not hashed', (t) => {
  const root = fs.realpathSync(tmpDir('adopt-drift-dirty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'repo');
  fs.cpSync(path.join(FIXTURES, 'adopt', 'node-app'), dir, { recursive: true });
  sh(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.factory-adopt/\n');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'init');
  fs.appendFileSync(path.join(dir, 'AI_RULES.md'), 'uncommitted\n');
  assert.equal(adopt([dir]).code, 0);
  const out = path.join(dir, '.factory-adopt');
  const sk = JSON.parse(fs.readFileSync(path.join(out, 'rules.skeleton.json'), 'utf8')).rules;
  fs.writeFileSync(path.join(out, 'rules.json'), JSON.stringify(sk.map((x) => ({ id: x.id, class: 'judgement', reason: 'review only' }))));
  const ss = JSON.parse(fs.readFileSync(path.join(out, 'skills.skeleton.json'), 'utf8')).skills;
  fs.writeFileSync(path.join(out, 'skills.json'), JSON.stringify(ss.map((x) => ({ name: x.name, decision: 'leave alone', reason: 'repo-local' }))));
  fs.writeFileSync(path.join(out, 'project.md'), ['## Commands', '## Layout', '## Layering rules', '## Security invariants', '## Conventions', '## Docs to read', '## Local skills', ''].join('\n'));
  const f = adopt(['finish', dir]);
  assert.equal(f.code, 0, f.out + f.err);
  const pm = fs.readFileSync(path.join(out, 'project.md'), 'utf8');
  assert.match(pm, /skipped:\n {2}- file: AI_RULES\.md\n {4}reason: uncommitted changes/);
  assert.ok(!/docs:\n {2}- file: AI_RULES\.md/.test(pm));
  // N1: finish says so, on the terminal and in REPORT.md
  assert.match(f.err, /AI_RULES\.md not hashed \(uncommitted changes\): commit it and run finish again/);
  assert.match(fs.readFileSync(path.join(out, 'REPORT.md'), 'utf8'), /AI_RULES\.md`? not hashed \(uncommitted changes\)/);
});

test('N3: finish warns when a hashed rule document differs from origin/<base> or HEAD is not on origin/<base>; silent when pushed', (t) => {
  const root = fs.realpathSync(tmpDir('adopt-drift-n3-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'repo'), origin = path.join(root, 'origin.git');
  fs.cpSync(path.join(FIXTURES, 'adopt', 'node-app'), dir, { recursive: true });
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.factory-adopt/\n');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'init'); sh(dir, 'remote', 'add', 'origin', origin); sh(dir, 'push', '-q', '-u', 'origin', 'main');
  assert.equal(adopt([dir, '--base', 'main']).code, 0);
  const out = path.join(dir, '.factory-adopt');
  const sk = JSON.parse(fs.readFileSync(path.join(out, 'rules.skeleton.json'), 'utf8')).rules;
  fs.writeFileSync(path.join(out, 'rules.json'), JSON.stringify(sk.map((x) => ({ id: x.id, class: 'judgement', reason: 'review only' }))));
  const ss = JSON.parse(fs.readFileSync(path.join(out, 'skills.skeleton.json'), 'utf8')).skills;
  fs.writeFileSync(path.join(out, 'skills.json'), JSON.stringify(ss.map((x) => ({ name: x.name, decision: 'leave alone', reason: 'repo-local' }))));
  fs.writeFileSync(path.join(out, 'project.md'), ['## Commands', '## Layout', '## Layering rules', '## Security invariants', '## Conventions', '## Docs to read', '## Local skills', ''].join('\n'));
  const clean = adopt(['finish', dir, '--base', 'main']);
  assert.equal(clean.code, 0, clean.out + clean.err);
  assert.doesNotMatch(clean.err, /differs from origin|is not on origin/);
  // a local commit edits the rule document and is not pushed
  fs.appendFileSync(path.join(dir, 'AI_RULES.md'), 'Local edit.\n');
  sh(dir, 'commit', '-q', '-am', 'local');
  const f = adopt(['finish', dir, '--base', 'main']);
  assert.equal(f.code, 0, f.out + f.err);
  assert.match(f.err, /AI_RULES\.md differs from origin\/main: merge it with the profile or --check will report drift/);
  assert.match(f.err, /HEAD is not on origin\/main: if this branch is squash-merged, the scripts and CI baseline will be missing/);
  const rep = fs.readFileSync(path.join(out, 'REPORT.md'), 'utf8');
  assert.match(rep, /differs from origin\/main/);
  assert.match(rep, /HEAD is not on origin\/main/);
});

// ---- deliver init --------------------------------------------------------------------------------------------------------
function initWith(t, extra, { profileOf } = {}) {
  const root = fs.realpathSync(tmpDir('adopt-drift-init-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git'), work = path.join(root, 'work'), bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.copyFileSync(FAKE_GH, path.join(bin, 'gh.mjs'));
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec node "${path.join(bin, 'gh.mjs')}" "$@"\n`, { mode: 0o755 });
  const rw = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_0: 'git@github.com:o/r.git' };
  const env0 = { ...process.env, ...rw };
  const g = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8', env: env0 }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  g(root, 'init', '-q', '--bare', '-b', 'main', origin);
  g(root, 'clone', '-q', origin, work);
  g(work, 'config', 'user.email', 't@x'); g(work, 'config', 'user.name', 't');
  g(work, 'remote', 'set-url', 'origin', 'git@github.com:o/r.git');
  const write = (files) => { for (const [p, v] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(work, p)), { recursive: true }); fs.writeFileSync(path.join(work, p), v); } };
  write({ '.product/features/FEATURE-001.md': '---\ntype: feature-spec\nid: FEATURE-001\nopportunity: OPP-001\nstatus: ready\n---\n# F\n\nbody\n',
    '.product/delivery.json': JSON.stringify({ protected_branches: [] }), 'README.md': 'hi\n', 'AI_RULES.md': RULES, 'package.json': PKG, ...extra });
  g(work, 'checkout', '-q', '-b', 'main'); g(work, 'add', '-A'); g(work, 'commit', '-q', '-m', 'init');
  if (profileOf) { write({ '.factory/project.md': profileOf(g(work, 'rev-parse', 'HEAD')) }); g(work, 'add', '-A'); g(work, 'commit', '-q', '-m', 'profile'); }
  g(work, 'push', '-q', '-u', 'origin', 'main');
  const state = path.join(root, 'gh-state.json');
  fs.writeFileSync(state, JSON.stringify({ origin, prs: [], calls: [], required: [{ name: 'ci', bucket: 'pass' }], checkQueue: [] }));
  const env = { ...env0, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_GH_STATE: state, SKILL_RUNLOG: 'off', FACTORY_HOME: path.join(root, 'fhome') };
  const r = spawnSync('node', [DELIVER, 'init', '--dir', work], { encoding: 'utf8', env });
  let json; try { json = JSON.parse(r.stdout); } catch { /* not json */ }
  return { code: r.status, err: r.stderr, out: r.stdout, json };
}
const profileWarnings = (r) => (r.json?.warnings || []).filter((w) => /project profile/.test(w));

test('deliver init: a stale profile gives one warning naming the document and exits 0', (t) => {
  const r = initWith(t, {}, { profileOf: (c) => profile([['AI_RULES.md', sha('# older rules\n')]], { commit: c }) });
  assert.equal(r.code, 0, r.err + r.out);
  const w = profileWarnings(r);
  assert.equal(w.length, 1, JSON.stringify(r.json?.warnings));
  assert.match(w[0], /^project profile older than AI_RULES\.md; run adopt --check/);
});

test('deliver init: a fresh profile or no profile gives no profile warning', (t) => {
  const fresh = initWith(t, {}, { profileOf: (c) => profile([['AI_RULES.md', sha(RULES)]], { commit: c }) });
  assert.equal(fresh.code, 0, fresh.err);
  assert.deepEqual(profileWarnings(fresh), []);
  const none = initWith(t, {});
  assert.equal(none.code, 0, none.err);
  assert.deepEqual(profileWarnings(none), []);
});

test('deliver init: a malformed profile gives one warning and never dies', (t) => {
  const r = initWith(t, {}, { profileOf: () => '---\ncommit: nope\n' });
  assert.equal(r.code, 0, r.err + r.out);
  const w = profileWarnings(r);
  assert.equal(w.length, 1, JSON.stringify(r.json?.warnings));
  assert.match(w[0], /run adopt --check/);
});

test('deliver init: a token-shaped rule-document name in the front matter is redacted in the warning', (t) => {
  const tok = `docs/gh${'p'}_${'A1b2C3d4E5'.repeat(4)}.md`;
  const r = initWith(t, { [tok]: RULES }, { profileOf: (c) => profile([['AI_RULES.md', sha(RULES)], [tok, sha('old')]], { commit: c }) });
  assert.equal(r.code, 0, r.err + r.out);
  const w = profileWarnings(r);
  assert.equal(w.length, 1, JSON.stringify(r.json?.warnings));
  assert.ok(!r.out.includes(tok.slice(5, -3)), r.out);
});

test('N4: deliver init gives exactly one "drift check incomplete" warning when the recorded commit is unknown', (t) => {
  const r = initWith(t, {}, { profileOf: () => profile([['AI_RULES.md', sha(RULES)]], { commit: 'b'.repeat(40) }) });
  assert.equal(r.code, 0, r.err + r.out);
  const w = profileWarnings(r);
  assert.equal(w.length, 1, JSON.stringify(r.json?.warnings));
  assert.match(w[0], /^project profile drift check incomplete \(/);
  assert.match(w[0], /run adopt --check$/);
});
