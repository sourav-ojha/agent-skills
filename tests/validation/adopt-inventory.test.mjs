import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpDir } from './helpers.mjs';
import { inventory } from '../../skills/delivery-orchestrator/core/scripts/lib/adoptinv.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'adopt');
const copy = (name) => { const d = tmpDir('adopt-inv-'); fs.cpSync(path.join(FIX, name), d, { recursive: true }); return d; };
const git = (d, ...a) => spawnSync('git', a, { cwd: d, encoding: 'utf8' });
function nodeApp() {
  const d = copy('node-app');
  git(d, 'init', '-q'); git(d, 'add', '-A');
  return d;
}

test('node-app inventory', () => {
  const d = nodeApp();
  const inv = inventory(d);
  assert.equal(inv.git, true);
  assert.equal(inv.packageManager, 'npm');
  assert.deepEqual(inv.scripts.map((s) => s.name), ['test', 'lint', 'typecheck', 'build', 'migrate', 'seed', 'start']);
  assert.deepEqual(inv.scripts.find((s) => s.name === 'test'), { name: 'test', command: 'node --test', cite: 'package.json:6' });
  assert.equal(inv.scripts.find((s) => s.name === 'start').cite, 'package.json:12');
  assert.equal(inv.workflows.length, 1);
  const wf = inv.workflows[0];
  assert.equal(wf.file, '.github/workflows/ci.yml');
  const t = wf.jobs.find((j) => j.id === 'test');
  assert.equal(t.name, 'Unit tests');
  assert.equal(t.onPullRequest, true);
  assert.deepEqual(t.paths, ['src/**', 'package.json']);
  assert.equal(t.matrix, true);
  assert.match(t.cite, /^\.github\/workflows\/ci\.yml:\d+$/);
  const l = wf.jobs.find((j) => j.id === 'lint');
  assert.equal(l.matrix, false);
  assert.equal(l.name, 'lint');
  assert.equal(inv.compose.file, 'docker-compose.yml');
  const pg = inv.compose.services.find((s) => s.name === 'postgres');
  assert.equal(pg.image, 'postgres:17-alpine');
  assert.deepEqual(pg.ports, [5432]);
  assert.ok(inv.compose.services.find((s) => s.name === 'redis'));
  assert.deepEqual(inv.envNames, [{ file: '.env.example', names: ['DATABASE_URL', 'REDIS_URL', 'API_TOKEN'] }]);
  const all = JSON.stringify(inv);
  for (const v of ['s3cretvalue', 'tok_abc123', 'hunter2-secret']) assert.ok(!all.includes(v), v);
  assert.deepEqual(inv.localSkills, [{ name: 'tdd', description: 'Write the failing test first', file: '.claude/skills/tdd/SKILL.md' }]);
  assert.deepEqual(inv.localAgents, ['.claude/agents/reviewer.md']);
  assert.ok(inv.ruleDocs.includes('AI_RULES.md'));
  assert.deepEqual(inv.adrs, [{ file: 'docs/adr/0001-use-postgres.md', title: 'ADR 1: Use Postgres' }]);
  assert.deepEqual(inv.missing, []);
  assert.equal(inv.truncated, false);
});

test('credential env files are never opened', () => {
  const d = nodeApp();
  fs.writeFileSync(path.join(d, '.env'), 'REAL_SECRET=abc\n');
  fs.writeFileSync(path.join(d, '.env.local'), 'LOCAL_SECRET=abc\n');
  const all = JSON.stringify(inventory(d));
  assert.ok(!all.includes('REAL_SECRET') && !all.includes('LOCAL_SECRET'));
});

test('monorepo workspaces', () => {
  const inv = inventory(copy('monorepo'));
  assert.deepEqual(inv.workspaces, ['packages/*']);
  assert.equal(inv.git, false);
  assert.ok(inv.missing.includes('ci'));
  assert.ok(!inv.missing.includes('package.json'));
});

test('bare repo and non-git dir', () => {
  const inv = inventory(copy('bare'));
  assert.deepEqual(inv.missing, ['package.json', 'ci']);
  assert.equal(inv.git, false);
  assert.equal(inv.packageManager, null);
  assert.deepEqual(inv.scripts, []);
  assert.equal(inv.compose, null);
  const noReadme = tmpDir('adopt-inv-');
  assert.deepEqual(inventory(noReadme).missing, ['package.json', 'ci', 'readme']);
});

test('unparseable workflow goes to missing, bad package.json does not throw', () => {
  const d = copy('bare');
  fs.mkdirSync(path.join(d, '.github/workflows'), { recursive: true });
  fs.writeFileSync(path.join(d, '.github/workflows/odd.yml'), 'name: odd\non: push\n');
  fs.writeFileSync(path.join(d, 'package.json'), '{ not json');
  const inv = inventory(d);
  assert.ok(inv.missing.includes('workflow:.github/workflows/odd.yml'));
  assert.ok(inv.missing.includes('package.json'));
  assert.ok(!inv.missing.includes('ci'));
});

test('package manager follows lockfile', () => {
  for (const [lock, pm] of [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lockb', 'bun'], ['bun.lock', 'bun']]) {
    const d = copy('monorepo');
    fs.writeFileSync(path.join(d, lock), '');
    assert.equal(inventory(d).packageManager, pm, lock);
  }
});

// ---- parser edge cases ----
const mk = (files) => { const d = tmpDir('adopt-inv-'); for (const [rel, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), t); } return d; };
const wf = (on, extra = '') => `name: x\n${on}\njobs:\n  build:\n    runs-on: ubuntu-latest\n${extra}`;
const WF = '.github/workflows/w.yml';
const jobs = (inv) => inv.workflows[0]?.jobs;

test('on: string, list and block forms; non-PR triggers are onPullRequest:false', () => {
  assert.equal(jobs(inventory(mk({ [WF]: wf('on: pull_request') })))[0].onPullRequest, true);
  assert.equal(jobs(inventory(mk({ [WF]: wf('on: [push, pull_request]') })))[0].onPullRequest, true);
  assert.equal(jobs(inventory(mk({ [WF]: wf('on: push') })))[0].onPullRequest, false);
  assert.equal(jobs(inventory(mk({ [WF]: wf('on: [push]') })))[0].onPullRequest, false);
  assert.equal(jobs(inventory(mk({ [WF]: wf('on:\n  push:\n    branches: [main]') })))[0].onPullRequest, false);
  assert.equal(jobs(inventory(mk({ [WF]: wf('on:\n  - push\n  - pull_request') })))[0].onPullRequest, true);
  assert.equal(jobs(inventory(mk({ [WF]: wf('on:\n- pull_request') })))[0].onPullRequest, true);
});

test('flow-map on: is reported in missing, never guessed', () => {
  const inv = inventory(mk({ [WF]: wf('on: {pull_request: {paths: [a]}}') }));
  assert.deepEqual(inv.workflows, []);
  assert.ok(inv.missing.includes(`workflow:${WF}`));
});

test('same-indent block sequences are read (workflow paths and compose ports)', () => {
  const inv = inventory(mk({
    [WF]: wf('on:\n  pull_request:\n    paths:\n    - "src/**"\n    - \'lib/**\'\n    branches: [main]'),
    'compose.yaml': 'services:\n  db:\n    image: postgres:17\n    ports:\n    - "5432:5432"\n    - 127.0.0.1:5433:5432\n    environment:\n      A: b\n  cache:\n    image: redis:7\n    ports:\n      - 6379:6379/tcp\n',
  }));
  assert.deepEqual(jobs(inv)[0].paths, ['src/**', 'lib/**']);
  assert.equal(inv.compose.file, 'compose.yaml');
  assert.deepEqual(inv.compose.services.find((s) => s.name === 'db').ports, [5432, 5433]);
  assert.deepEqual(inv.compose.services.find((s) => s.name === 'cache').ports, [6379]);
  assert.equal(inv.compose.services.find((s) => s.name === 'cache').image, 'redis:7');
});

test('a paths/ports key with no list is reported in missing', () => {
  const a = inventory(mk({ [WF]: wf('on:\n  pull_request:\n    paths:\n    branches: [main]') }));
  assert.ok(a.missing.includes(`workflow:${WF}`));
  const b = inventory(mk({ 'docker-compose.yml': 'services:\n  db:\n    image: x\n    ports:\n    environment:\n      A: b\n' }));
  assert.equal(b.compose, null);
  assert.ok(b.missing.includes('compose:docker-compose.yml'));
});

test('tab-indented workflow and compose go to missing', () => {
  const inv = inventory(mk({ [WF]: 'on: push\njobs:\n\tbuild:\n\t\truns-on: x\n', 'docker-compose.yml': 'services:\n\tdb:\n\t\timage: x\n' }));
  assert.ok(inv.missing.includes(`workflow:${WF}`));
  assert.ok(inv.missing.includes('compose:docker-compose.yml'));
});

test('workspaces as {packages}, pnpm-workspace.yaml, packageManager fallback and lockfile precedence', () => {
  assert.deepEqual(inventory(mk({ 'package.json': '{"workspaces":{"packages":["apps/*","libs/*"]}}' })).workspaces, ['apps/*', 'libs/*']);
  const p = inventory(mk({ 'package.json': '{"name":"x"}', 'pnpm-workspace.yaml': 'packages:\n  - "apps/*"\n  - tools/*\n' }));
  assert.deepEqual(p.workspaces, ['apps/*', 'tools/*']);
  assert.equal(inventory(mk({ 'package.json': '{"packageManager":"pnpm@9.1.0"}' })).packageManager, 'pnpm');
  assert.equal(inventory(mk({ 'package.json': '{"packageManager":"yarn@4.0.0"}', 'package-lock.json': '{}' })).packageManager, 'npm');
  assert.equal(inventory(mk({ 'package.json': '{"packageManager":"weird@1"}' })).packageManager, null);
});

test('script citations: pretty and minified package.json', () => {
  const pretty = inventory(mk({ 'package.json': '{\n  "scripts": {\n    "a": "x",\n    "b": "y"\n  }\n}\n' }));
  assert.deepEqual(pretty.scripts.map((s) => s.cite), ['package.json:3', 'package.json:4']);
  const mini = inventory(mk({ 'package.json': '{"scripts":{"test":"node --test","lint":"eslint ."}}' }));
  assert.deepEqual(mini.scripts.map((s) => [s.name, s.cite]), [['test', 'package.json:1'], ['lint', 'package.json:1']]);
});

test('node-app compose lists redis ports and credential-bearing env values stay out', () => {
  const inv = inventory(nodeApp());
  assert.deepEqual(inv.compose.services.find((s) => s.name === 'redis').ports, [6379]);
  assert.equal(inv.compose.services.find((s) => s.name === 'redis').image, 'redis:7');
});

test('dirs lists every directory holding a listed file (structure only)', () => {
  const d = copy('node-app');
  fs.mkdirSync(path.join(d, 'db', 'migrations'), { recursive: true });
  fs.writeFileSync(path.join(d, 'db', 'migrations', '001.sql'), 'select 1;\n');
  const inv = inventory(d);
  for (const x of ['db', 'db/migrations', '.github', '.github/workflows', 'docs/adr']) assert.ok(inv.dirs.includes(x), x);
  assert.deepEqual(inv.dirs, [...inv.dirs].sort());
  assert.deepEqual(inventory(copy('bare')).dirs, []);
});
