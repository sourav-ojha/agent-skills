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
