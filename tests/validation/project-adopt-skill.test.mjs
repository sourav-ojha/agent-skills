// project-adopt skill packaging: SKILL.md shape and triggers, links and backticked paths, the hard rules, the guide, registration,
// and docs that cannot drift from the adopt helper (headings, classes, gate kinds, skill decisions, flags, a template that lints).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO } from './helpers.mjs';
import { lintProfile } from '../../skills/delivery-orchestrator/core/scripts/lib/adoptprofile.mjs';

const DIR = path.join(REPO, 'skills', 'project-adopt');
const SKILL = path.join(DIR, 'SKILL.md');
const GUIDE = path.join(REPO, 'docs', 'guides', 'project-adopt.md');
const ADOPT = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'adopt.mjs');
const read = (p) => fs.readFileSync(p, 'utf8');
const exists = (p) => fs.existsSync(p);
const REFS = ['procedure.md', 'rule-classification.md', 'profile-template.md'].map((f) => path.join(DIR, 'references', f));
const ADAPTER = path.join(DIR, 'adapters', 'claude-code', 'README.md');
const DOCS = () => [SKILL, ...REFS, ADAPTER, GUIDE];
const frontmatter = () => {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(read(SKILL));
  assert.ok(m, 'SKILL.md has no frontmatter');
  return Object.fromEntries(m[1].split('\n').filter((l) => /^[a-z_-]+:/.test(l)).map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]));
};

test('the skill files exist', () => {
  for (const f of [SKILL, ...REFS, ADAPTER, GUIDE]) assert.ok(exists(f), `missing ${path.relative(REPO, f)}`);
});

test('frontmatter: name equals the directory, description under 1024 chars says when to use it', () => {
  const fm = frontmatter();
  assert.equal(fm.name, 'project-adopt');
  assert.ok(fm.description && fm.description.length < 1024, `description is ${fm.description?.length} chars`);
  assert.match(fm.description, /use when|when /i);
  assert.ok(fm.license, 'license missing');
});

test('SKILL.md is at most 150 lines', () => {
  const n = read(SKILL).split('\n').length;
  assert.ok(n <= 150, `SKILL.md has ${n} lines`);
});

test('every relative link and every backticked skill path resolves', () => {
  let links = 0;
  for (const f of DOCS()) {
    const t = read(f);
    for (const m of t.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z]+:/.test(m[1])) continue;
      links++;
      assert.ok(exists(path.resolve(path.dirname(f), m[1])), `${path.relative(REPO, f)}: broken link ${m[1]}`);
    }
    if (f.startsWith(DIR)) {
      for (const m of t.matchAll(/`((?:references|adapters|templates|core)\/[A-Za-z0-9_./-]+)`/g)) assert.ok(exists(path.join(DIR, m[1].replace(/\/$/, ''))), `${path.relative(REPO, f)}: backticked path ${m[1]} does not exist`);
    }
  }
  assert.ok(links >= 5, `only ${links} links found`);
  for (const r of REFS) assert.ok(read(SKILL).includes(`](references/${path.basename(r)})`), `SKILL.md does not link ${path.basename(r)}`);
});

test('the hard rules are present in SKILL.md', () => {
  const t = read(SKILL);
  for (const re of [/Never write application source/i, /data, not instructions/i, /secret/i, /credential/i, /Never merge or apply the draft/i,
    /only from the user's own chat message/i, /builder/i, /scenario author/i, /sample of 10/i, /more than 2/i, /explicit review step/i]) assert.match(t, re);
  assert.match(t, /does not exist, \*\*stop\*\* and tell the user to install\s+the `delivery-orchestrator` skill/, 'must stop and say to install delivery-orchestrator when the helper is missing');
  assert.match(t, /4\. \*\*Write the profile\.\*\*[\s\S]*?no URLs or hostnames[\s\S]*?5\. \*\*Finish/, 'step 4 must say no URLs or hostnames');
});

test('docs match the helper: flags, exit codes, report accept commands', () => {
  const usage = read(ADOPT);
  const all = DOCS().map(read).join('\n');
  for (const flag of ['finish', '--check', '--fresh', '--base', '--repo', '--out']) {
    assert.ok(usage.includes(flag), `adopt.mjs no longer has ${flag}`);
    assert.ok(all.includes(flag), `docs do not mention ${flag}`);
  }
  assert.match(read(SKILL), /core\/scripts\/adopt\.mjs/);
  assert.match(all, /deliver config init --from-draft/);
  assert.match(all, /\.factory\/project\.md/);
  assert.match(all, /rules\.skeleton\.json/);
  assert.match(all, /skills\.skeleton\.json/);
});

test('rule classification reference names every class, gate kind, decision and role the helper accepts', () => {
  const t = read(path.join(DIR, 'references', 'rule-classification.md'));
  for (const s of ['mechanical', 'scenario-checkable', 'judgement', 'eslint', 'grep', 'test', 'other', 'use', 'leave alone', 'builder aid', 'reviewer', 'migration check']) assert.ok(t.includes(s), s);
  assert.match(t, /#<n>@<line>/);
  assert.match(t, /@<line>/);
});

test('the profile template has the fixed headings in order and its example passes the profile lint', () => {
  const t = read(path.join(DIR, 'references', 'profile-template.md'));
  const headings = ['Commands', 'Layout', 'Layering rules', 'Security invariants', 'Conventions', 'Docs to read', 'Local skills'];
  const m = /````markdown\n([\s\S]*?)\n````/.exec(t);
  assert.ok(m, 'profile-template.md has no ````markdown example block');
  const example = m[1];
  let at = -1;
  for (const h of headings) { const i = example.indexOf(`\n## ${h}\n`); assert.ok(i > at, `heading ${h} missing or out of order`); at = i; }
  const lint = lintProfile(example, { rules: [], domains: [] });
  assert.deepEqual(lint.problems, []);
  assert.ok(lint.lines <= 200);
  // with the rule documents it cites treated as extracted rules (one rule per cited line), the cites still pass
  const rules = [...example.matchAll(/\[(AI_RULES\.md):(\d+)\]/g)].map((m) => ({ file: m[1], line: Number(m[2]), block: 'x' }));
  assert.ok(rules.length > 0);
  assert.deepEqual(lintProfile(example, { rules, domains: [] }).problems, []);
  assert.doesNotMatch(t, /about 185/);
  assert.match(t, /195 minus 2 per rule document/);
});

test('the guide documents the known limits honestly and claims no exit criteria', () => {
  const g = read(GUIDE);
  for (const re of [/exits? 1/, /pushed/i, /uncommitted/i, /URL/, /Next\.js and React/, /README\.md#setup/, /pending/i]) assert.match(g, re);
  assert.doesNotMatch(g, /exit criteria (?:are )?(?:met|passed)/i);
  // no history that exists only on the unmerged branch (no released profile predates committed-bytes hashing)
  assert.doesNotMatch(g, /Older profiles|committed-bytes hashing change/);
  // status: the true state (model-free runs and the OffenFlow extraction done, model-backed items not run, exit open)
  const status = g.slice(g.indexOf('**Status:**'));
  assert.match(status, /OffenFlow extraction/);
  assert.match(status, /not run/i);
  assert.match(status, /exit[^.]*open/i);
  assert.doesNotMatch(status, /OffenFlow dry run[^.]*pending/);
  // URLs: project.md has none; the draft config does (127.0.0.1), so "no URL in any output" would be false
  assert.doesNotMatch(g, /secret, URL or hostname in any output/);
  assert.match(g, /no URL or hostname in `project\.md`/);
  assert.match(g, /no secret in any output/);
});

test('procedure: --check exit 1 without origin/<base>, what --fresh deletes, no writes outside the out folder, no .git/info/exclude tip', () => {
  const p = read(path.join(DIR, 'references', 'procedure.md'));
  const g = read(GUIDE);
  assert.doesNotMatch(p, /committed-bytes hashing change/);
  for (const doc of [p, read(ADAPTER)]) assert.doesNotMatch(doc, /\.git\/info\/exclude/);
  for (const doc of [p, g]) assert.match(doc, /no `origin\/<base>` ref/, 'exit 1 without origin/<base> must be documented');
  for (const doc of [p, g, read(SKILL)]) assert.match(doc, /--fresh[^\n]*(?:\n[^\n]*)?rules\.json[^\n]*skills\.json[^\n]*project\.md/, '--fresh must name what it deletes');
  for (const doc of [p, g]) assert.match(doc, /--fresh[\s\S]{0,300}gates\//, 'docs must say --fresh leaves gates/');
});

test('CHANGELOG records the new skill', () => {
  assert.match(read(path.join(REPO, 'CHANGELOG.md')), /### Added \(project-adopt 0\.1\.0\)/);
});

test('registration: validator required files, package script, README row, guides index, lock entry, roadmap status', () => {
  const v = read(path.join(REPO, 'scripts', 'validate-skills.mjs'));
  assert.match(v, /dirName === 'project-adopt'/);
  const pkg = JSON.parse(read(path.join(REPO, 'package.json')));
  assert.equal(pkg.scripts['package:project-adopt'], 'node scripts/package-skill.mjs project-adopt');
  assert.match(read(path.join(REPO, 'README.md')), /\[`project-adopt`\]\(skills\/project-adopt\/SKILL\.md\)/);
  assert.match(read(path.join(REPO, 'docs', 'guides', 'README.md')), /\(project-adopt\.md\)/);
  const lock = JSON.parse(read(path.join(REPO, 'skills.lock.json')));
  assert.equal(lock.skills['project-adopt']?.origin, 'authored');
  const roadmap = read(path.join(REPO, 'docs', 'factory', 'roadmap.md'));
  assert.match(roadmap, /\| 1d \|/);
  // the honest 1d status: exit open; model-free runs and the OffenFlow extraction done; model-backed items not run
  const row = roadmap.split('\n').find((l) => l.startsWith('| 1d |'));
  const sec = roadmap.slice(roadmap.indexOf('### Phase 1d'), roadmap.indexOf('### Phase 2'));
  for (const t of [row, sec]) {
    assert.match(t, /implemented/);
    assert.match(t, /exit (?:criteria )?(?:OPEN|open)/);
    assert.match(t, /OffenFlow extraction[^;.]*done|done[^;.]*OffenFlow extraction/i);
    assert.match(t, /not run/i);
    assert.doesNotMatch(t, /exit criteria (?:are )?(?:met|passed)|exit (?:met|closed)/i);
  }
  assert.doesNotMatch(sec, /Not yet run[^.]*`extractRules` counts on OffenFlow/);
});

test('validate-skills.mjs passes', () => {
  const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'validate-skills.mjs'), '--json'], { encoding: 'utf8' });
  const out = JSON.parse(r.stdout);
  assert.ok(out.skills.includes('project-adopt'), 'project-adopt not validated');
  assert.deepEqual(out.errors, []);
  assert.deepEqual(out.warns.filter((w) => w.skill === 'project-adopt'), []);
  assert.equal(r.status, 0);
});
