// The seven PR-review specialists ship with pr-review-orchestrator and install as Claude Code agents.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, tmpDir } from './helpers.mjs';

const SKILL = path.join(REPO, 'skills', 'pr-review-orchestrator');
const INSTALL = path.join(SKILL, 'core/scripts/install-agents.mjs');
const { loadSpecialists, renderClaude, sha, shippedHashes } = await import(INSTALL);
const specs = loadSpecialists();
const run = (proj, ...more) => spawnSync('node', [INSTALL, '--scope', 'project', '--project-dir', proj, ...more], { encoding: 'utf8' });
const agentFile = (proj, name) => path.join(proj, '.claude', 'agents', `${name}.md`);

test('every in-house specialist the SKILL.md dispatches is shipped, and nothing extra is', () => {
  const md = fs.readFileSync(path.join(SKILL, 'SKILL.md'), 'utf8');
  const named = new Set([...md.matchAll(/\| `(pr-[a-z0-9-]+)` \|/g)].map((m) => m[1])); // plugin agents carry a "pkg:" prefix, so they do not match
  assert.equal(named.size, 7);
  assert.deepEqual([...named].sort(), specs.map((s) => s.name).sort());
});

test('each specialist has a body, one-line description, no Edit/Write tool, and renders valid frontmatter', () => {
  for (const s of specs) {
    assert.ok(s.body.trim().length > 200, `${s.name}: body`);
    const out = renderClaude(s);
    const m = /^---\n([\s\S]*?)\n---\n\n/.exec(out);
    assert.ok(m, `${s.name}: frontmatter`);
    const fm = Object.fromEntries(m[1].split('\n').map((l) => [l.slice(0, l.indexOf(': ')), l.slice(l.indexOf(': ') + 2)]));
    assert.equal(fm.name, s.name);
    assert.ok(fm.description.length > 40 && !fm.description.includes('\n'));
    assert.ok(!/\b(Edit|Write|NotebookEdit)\b/.test(fm.tools), `${s.name}: tools ${fm.tools}`);
    assert.equal(fm.model, 'inherit');
    assert.ok(out.endsWith(s.body));
  }
});

test('a description that plain YAML would misread is quoted; a plain one is not', () => {
  const d = (description) => /^description: (.*)$/m.exec(renderClaude({ ...specs[0], description }))[1];
  assert.equal(d('Reviews: things # and more'), JSON.stringify('Reviews: things # and more'));
  for (const v of ['null', 'True', '123', '~', 'Reviews things:', '- starts like a list']) assert.equal(d(v), JSON.stringify(v), v);
  assert.equal(d('Reviews a change. Use during PR review.'), 'Reviews a change. Use during PR review.');
  assert.throws(() => renderClaude({ ...specs[0], description: 'two\u2028lines' }), /one line/);
});

test('shipped-hashes.json lists the current text of every specialist (append a new hash on every change, never drop old ones)', () => {
  const known = shippedHashes();
  for (const s of specs) assert.ok((known[s.name] || []).includes(sha(renderClaude(s))), `${s.name}: add sha256 of its rendered text to core/specialists/shipped-hashes.json`);
  assert.deepEqual(Object.keys(known).sort(), specs.map((s) => s.name).sort());
});

test('install writes all seven; a second run changes nothing and exits 0', () => {
  const proj = tmpDir('prs-');
  const r1 = run(proj);
  assert.equal(r1.status, 0, r1.stderr);
  for (const s of specs) assert.equal(fs.readFileSync(agentFile(proj, s.name), 'utf8'), renderClaude(s));
  const r2 = run(proj);
  assert.equal(r2.status, 0);
  assert.equal(r2.stdout.split('\n').filter((l) => l.startsWith('unchanged')).length, 7);
});

test('a hand-edited agent is kept, reported as a conflict (exit 1), and only --force overwrites it', () => {
  const proj = tmpDir('prs-');
  run(proj);
  const f = agentFile(proj, 'pr-security-reviewer');
  fs.appendFileSync(f, '\nmy local rule\n');
  const r = run(proj);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /conflict .*pr-security-reviewer/);
  assert.match(fs.readFileSync(f, 'utf8'), /my local rule/);
  const forced = run(proj, '--force');
  assert.equal(forced.status, 0);
  assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /my local rule/);
});

test('an unedited file from an EARLIER shipped version is upgraded and is removable; the same text edited by hand is not', () => {
  const copy = path.join(tmpDir('prs-skill-'), 'pr-review-orchestrator');
  fs.cpSync(SKILL, copy, { recursive: true });
  const proj = tmpDir('prs-');
  const go = (...a) => spawnSync('node', [path.join(copy, 'core/scripts/install-agents.mjs'), '--scope', 'project', '--project-dir', proj, ...a], { encoding: 'utf8' });
  assert.equal(go().status, 0);
  const installed = agentFile(proj, 'pr-security-reviewer'), old = fs.readFileSync(installed, 'utf8');
  fs.appendFileSync(path.join(copy, 'core/specialists/pr-security-reviewer.md'), '\nA new rule in a later release.\n'); // a later release: shipped text changes, the old hash stays listed
  const r = go();
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /upgrade .*pr-security-reviewer/);
  assert.match(fs.readFileSync(installed, 'utf8'), /A new rule in a later release/);
  assert.notEqual(fs.readFileSync(installed, 'utf8'), old);
  // the same file with a local edit on top of the old version matches no shipped version
  const other = agentFile(proj, 'pr-error-path-reviewer');
  fs.appendFileSync(other, '\nmy edit\n');
  fs.appendFileSync(path.join(copy, 'core/specialists/pr-error-path-reviewer.md'), '\nlater release\n');
  const r2 = go();
  assert.equal(r2.status, 1);
  assert.match(r2.stdout, /conflict .*pr-error-path-reviewer/);
  assert.match(fs.readFileSync(other, 'utf8'), /my edit/);
  // --remove on a still-listed old version deletes it
  fs.writeFileSync(installed, old);
  assert.match(go('--remove').stdout, /remove .*pr-security-reviewer/);
  assert.ok(!fs.existsSync(installed));
});

test('a path that is a directory or an unreadable file is never touched, even with --force, and no temp file is left', () => {
  const proj = tmpDir('prs-');
  run(proj);
  const dirPath = agentFile(proj, 'pr-security-reviewer');
  fs.rmSync(dirPath); fs.mkdirSync(dirPath);
  const noRead = agentFile(proj, 'pr-correctness-tracer');
  fs.writeFileSync(noRead, 'mine'); fs.chmodSync(noRead, 0o000);
  for (const flags of [[], ['--force'], ['--remove']]) {
    const r = run(proj, ...flags);
    assert.equal(r.status, 1, flags.join(' '));
    assert.match(r.stdout, /skipped .*pr-security-reviewer/);
    assert.ok(fs.statSync(dirPath).isDirectory());
  }
  if (process.getuid?.() !== 0) { // root can read a 000 file
    assert.match(run(proj, '--force').stdout, /skipped .*pr-correctness-tracer/);
    fs.chmodSync(noRead, 0o600);
    assert.equal(fs.readFileSync(noRead, 'utf8'), 'mine');
  }
  assert.deepEqual(fs.readdirSync(path.join(proj, '.claude', 'agents')).filter((f) => f.endsWith('.tmp')), []);
});

test('--dry-run writes nothing', () => {
  const proj = tmpDir('prs-');
  const r = run(proj, '--dry-run');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /would write/);
  assert.ok(!fs.existsSync(path.join(proj, '.claude')));
});

test('--remove deletes shipped files, keeps an edited one, and leaves unrelated agents alone', () => {
  const proj = tmpDir('prs-');
  run(proj);
  const other = path.join(proj, '.claude', 'agents', 'mine.md');
  fs.writeFileSync(other, 'keep me');
  fs.appendFileSync(agentFile(proj, 'pr-ops-perf-reviewer'), '\nedited\n');
  const r = run(proj, '--remove');
  assert.equal(r.status, 1); // the kept file is reported
  assert.match(r.stdout, /kept .*pr-ops-perf-reviewer/);
  assert.ok(fs.existsSync(agentFile(proj, 'pr-ops-perf-reviewer')));
  assert.ok(!fs.existsSync(agentFile(proj, 'pr-correctness-tracer')));
  assert.equal(fs.readFileSync(other, 'utf8'), 'keep me');
});

test('a symlinked agent file is refused before anything is written', () => {
  const proj = tmpDir('prs-');
  const outside = path.join(tmpDir('prs-out-'), 'target.md');
  fs.writeFileSync(outside, 'original');
  fs.mkdirSync(path.join(proj, '.claude', 'agents'), { recursive: true });
  fs.symlinkSync(outside, agentFile(proj, 'pr-error-path-reviewer'));
  const r = run(proj);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /symbolic link/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'original');
  assert.ok(!fs.existsSync(agentFile(proj, 'pr-correctness-tracer')), 'nothing else was written');
});

test('npm run validate stays clean with the specialists in place', () => {
  const r = spawnSync('node', [path.join(REPO, 'scripts/validate-skills.mjs'), '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout.slice(0, 600));
});
