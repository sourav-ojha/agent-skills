// `skills.mjs bootstrap` installs this repo's own skills by default; the vendored third-party ones (Superpowers) are opt-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, tmpDir } from './helpers.mjs';

const lock = JSON.parse(fs.readFileSync(path.join(REPO, 'skills.lock.json'), 'utf8')).skills;
const vendored = Object.entries(lock).filter(([, e]) => e.origin === 'vendored' && e.kind === 'skill').map(([n]) => n);
const run = (proj, ...more) => spawnSync('node', [path.join(REPO, 'scripts/skills.mjs'), 'bootstrap', '--scope', 'project', '--project-dir', proj, ...more], { encoding: 'utf8' });
const installed = (proj) => fs.existsSync(path.join(proj, '.claude/skills')) ? fs.readdirSync(path.join(proj, '.claude/skills')).sort() : [];

test('there are vendored skills to gate (guards the tests below)', () => assert.ok(vendored.length >= 10));

test('bootstrap installs the repo\'s own skills and none of the vendored ones, and says what it skipped', () => {
  const proj = tmpDir('boot-');
  const r = run(proj);
  assert.equal(r.status, 0, r.stderr);
  const got = installed(proj);
  assert.ok(got.includes('implementer') && got.includes('pr-review-orchestrator') && got.includes('delivery-orchestrator'));
  for (const v of vendored) assert.ok(!got.includes(v), `${v} must not be installed by default`);
  assert.match(r.stdout, new RegExp(`skipped ${vendored.length} vendored skills \\(opt in with --with-vendored`));
});

test('--with-vendored installs them too', () => {
  const proj = tmpDir('boot-');
  const r = run(proj, '--with-vendored');
  assert.equal(r.status, 0, r.stderr);
  const got = installed(proj);
  for (const v of vendored) assert.ok(got.includes(v), `${v} missing`);
  assert.doesNotMatch(r.stdout, /skipped \d+ vendored/);
});

test('--dry-run writes nothing and an already-installed vendored copy is left as it was', () => {
  const proj = tmpDir('boot-');
  assert.equal(run(proj, '--with-vendored').status, 0);
  const marker = path.join(proj, '.claude/skills/brainstorming/SKILL.md');
  const before = fs.readFileSync(marker, 'utf8');
  const r = run(proj); // default run afterwards must not remove or touch it
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(marker, 'utf8'), before);
  const dry = tmpDir('boot-');
  assert.equal(run(dry, '--dry-run').status, 0);
  assert.deepEqual(installed(dry), []);
});
