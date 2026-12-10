// delivery-orchestrator run records (P0.2): one metadata-only line per feature outcome, in .skill-runs/factory-runs.jsonl.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { REPO, tmpDir } from './helpers.mjs';
import { ready, good } from './factory-world.mjs';

const SK = path.join(REPO, 'skills', 'delivery-orchestrator');
const DELIVER = path.join(SK, 'core', 'scripts', 'deliver.mjs');
const FAKE = path.join(REPO, 'tests', 'validation', 'fixtures-gh', 'gh.mjs');
const q = await import(path.join(SK, 'core', 'scripts', 'lib', 'queue.mjs'));

// The local bare origin is reached through url.<path>.insteadOf passed PER PROCESS (GIT_CONFIG_COUNT), never written to the repo
// config: merge checks that origin resolves (after repo-config rewriting) to the pinned GitHub repository.
const GENV = new Map();
const sh = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, ...(GENV.get(cwd) || {}) } }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };

function spec(id, { status = 'ready', delivery, deps, title = `Feature ${id}` } = {}) {
  return `---\ntype: feature-spec\nid: ${id}\nopportunity: OPP-001\nstatus: ${status}\n${delivery ? `delivery: ${delivery}\n` : ''}${deps ? `depends_on: ${deps}\n` : ''}---\n# ${title}\n\nbody\n`;
}

// A work clone of a bare origin, a fake gh on PATH, and the given specs committed to main.
function setup(specs = { 'FEATURE-001': {} }, { config = { protected_branches: [] }, base = null } = {}) {
  const root = tmpDir('deliver-');
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.copyFileSync(FAKE, path.join(bin, 'gh.mjs'));
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec node "${path.join(bin, 'gh.mjs')}" "$@"\n`, { mode: 0o755 });
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, work);
  for (const [k, v] of [['user.email', 't@x'], ['user.name', 't']]) sh(work, 'config', k, v);
  const rw = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_0: 'git@github.com:o/r.git' }; // origin looks like the GitHub repo gh targets, but pushes go to the local bare repo
  GENV.set(work, rw);
  sh(work, 'remote', 'set-url', 'origin', 'git@github.com:o/r.git');
  fs.mkdirSync(path.join(work, '.product/features'), { recursive: true });
  for (const [id, o] of Object.entries(specs)) fs.writeFileSync(path.join(work, `.product/features/${id}.md`), spec(id, o));
  if (config) fs.writeFileSync(path.join(work, '.product/delivery.json'), JSON.stringify(config, null, 2));
  fs.writeFileSync(path.join(work, 'README.md'), 'hi\n');
  sh(work, 'checkout', '-q', '-b', 'main');
  sh(work, 'add', '-A'); sh(work, 'commit', '-q', '-m', 'init'); sh(work, 'push', '-q', '-u', 'origin', 'main');
  if (base) { sh(work, 'checkout', '-q', '-b', base); sh(work, 'push', '-q', '-u', 'origin', base); sh(work, 'checkout', '-q', 'main'); }
  const state = path.join(root, 'gh-state.json');
  const gs = { origin, prs: [], calls: [], required: [{ name: 'ci', bucket: 'pass' }], checkQueue: [[{ name: 'ci', bucket: 'pass', link: 'http://ci/1', state: 'SUCCESS' }]] };
  fs.writeFileSync(state, JSON.stringify(gs));
  const env = { ...process.env, ...rw, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_GH_STATE: state, SKILL_RUNLOG: 'off', FACTORY_HOME: path.join(root, 'fhome') };
  const d = (...a) => { const r = spawnSync('node', [DELIVER, ...a, '--dir', work], { encoding: 'utf8', env }); let json; try { json = JSON.parse(r.stdout); } catch { /* not json */ } return { code: r.status, out: r.stdout, err: r.stderr, json }; };
  const gh = () => JSON.parse(fs.readFileSync(state, 'utf8'));
  const setGh = (fn) => { const s = gh(); fn(s); fs.writeFileSync(state, JSON.stringify(s)); };
  return { root, origin, work, d, gh, setGh };
}

// What the implementer would leave behind: commits on the feature branch and a spec that says delivery: complete.
function build(env, id, { delivery = 'complete', file = `src/${id}.txt`, tier = 'T2' } = {}) {
  const spc = path.join(env.work, `.product/features/${id}.md`);
  fs.mkdirSync(path.dirname(path.join(env.work, file)), { recursive: true });
  fs.writeFileSync(path.join(env.work, file), `${id}\n`);
  fs.writeFileSync(spc, fs.readFileSync(spc, 'utf8').replace(/^status: ready/m, 'status: implemented').replace(/^---\n/, `---\ndelivery: ${delivery}\n`));
  sh(env.work, 'add', '-A'); sh(env.work, 'commit', '-q', '-m', `feat: ${id}`);
  return tier;
}
const body = (env) => { fs.mkdirSync(path.join(env.work, '.delivery'), { recursive: true }); const f = path.join(env.work, '.delivery', 'pr-body.md'); fs.writeFileSync(f, 'body\n'); return f; };
const FAST = ['--interval', '0', '--grace', '0', '--timeout', '1'];

function ship(env, id, { tier = 'T2', build: b = {} } = {}) {
  const n = env.d('next'); assert.equal(n.json.feature.id, id, n.out + n.err);
  build(env, id, b);
  assert.equal(env.d('built', id, '--tier', tier).code, 0);
  assert.equal(env.d('pr', id, '--title', `feat: ${id} thing`, '--body-file', body(env)).code, 0);
  return env.d('ci', id, ...FAST);
}

const SI = path.join(REPO, 'skills', 'skill-insights', 'core', 'scripts', 'si.mjs');
const rr = await import(path.join(SK, 'core', 'scripts', 'lib', 'runrecord.mjs'));
const records = (env) => { const f = path.join(env.work, '.skill-runs', 'factory-runs.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []; };
const siHash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 6); // what si.mjs does to a transcript folder name

test('projectHash equals the hash skill-insights computes for the transcript folder name', () => {
  assert.equal(rr.projectHash('/Users/a/b'), siHash('-Users-a-b'));
  assert.equal(rr.projectHash('/Users/a.b/c d'), siHash('-Users-a-b-c-d'));
  assert.equal(rr.projectHash('/x').length, 6);
});

test('skillStamp reads metadata.version and a sha256 prefix; latestPerFeature keeps the last record per run and feature', () => {
  const s = rr.skillStamp(SK);
  assert.match(s.version, /^\d+\.\d+\.\d+$/);
  assert.match(s.sha, /^[0-9a-f]{12}$/);
  const l = rr.latestPerFeature([
    { kind: 'factory-run', run: 'r', feature: 'F1', outcome: 'awaiting_human' }, { kind: 'factory-run', run: 'r', feature: 'F2', outcome: 'blocked' },
    { kind: 'factory-run', run: 'r', feature: 'F1', outcome: 'merged' }, { kind: 'factory-run', run: 'r2', feature: 'F1', outcome: 'skipped' },
  ]);
  assert.deepEqual(l.map((r) => `${r.run}/${r.feature}/${r.outcome}`), ['r/F1/merged', 'r/F2/blocked', 'r2/F1/skipped']);
});

// Phase 4 fix wave C1: the stamp covers the skill's code (core/ and references/), not SKILL.md alone, so a code-only change gives a
// new stamp; tests, node_modules, .git and symlinks are left out, and the digest does not depend on file-system order.
function stampSkill(files, order = Object.keys(files)) {
  const d = tmpDir('stamp-');
  for (const rel of order) { const p = path.join(d, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, files[rel]); }
  return d;
}
const STAMP_FILES = {
  'SKILL.md': '---\nname: x\nmetadata:\n  version: "1.2.0"\n---\n# X\n',
  'core/scripts/a.mjs': 'export const a = 1;\n',
  'core/scripts/lib/b.mjs': 'export const b = 2;\n',
  'references/r.md': '# R\n',
};
test('C1: skillStamp changes when a core or references file changes, keeps {version, 12-hex sha}', () => {
  const d = stampSkill(STAMP_FILES);
  const s0 = rr.skillStamp(d);
  assert.deepEqual(Object.keys(s0).sort(), ['sha', 'version']);
  assert.equal(s0.version, '1.2.0'); assert.match(s0.sha, /^[0-9a-f]{12}$/);
  fs.writeFileSync(path.join(d, 'core/scripts/lib/b.mjs'), 'export const b = 3;\n');
  const s1 = rr.skillStamp(d);
  assert.notEqual(s1.sha, s0.sha, 'a core code change gives a new stamp');
  fs.writeFileSync(path.join(d, 'core/scripts/lib/b.mjs'), STAMP_FILES['core/scripts/lib/b.mjs']);
  assert.equal(rr.skillStamp(d).sha, s0.sha, 'reverting restores the stamp');
  fs.writeFileSync(path.join(d, 'references/r.md'), '# R2\n');
  assert.notEqual(rr.skillStamp(d).sha, s0.sha, 'a references change gives a new stamp');
  fs.writeFileSync(path.join(d, 'references/r.md'), STAMP_FILES['references/r.md']);
  fs.writeFileSync(path.join(d, 'core/scripts/new.mjs'), '');
  assert.notEqual(rr.skillStamp(d).sha, s0.sha, 'a new (even empty) file gives a new stamp');
  fs.rmSync(path.join(d, 'core/scripts/new.mjs'));
  fs.renameSync(path.join(d, 'core/scripts/a.mjs'), path.join(d, 'core/scripts/a2.mjs'));
  assert.notEqual(rr.skillStamp(d).sha, s0.sha, 'a rename gives a new stamp');
});
test('C1: test files, node_modules, .git, .DS_Store and symlinks do not change the stamp', () => {
  const d = stampSkill(STAMP_FILES);
  const s0 = rr.skillStamp(d).sha;
  for (const [rel, text] of [['core/scripts/tests/x.mjs', 'x'], ['core/test/y.mjs', 'y'], ['core/scripts/__tests__/z.mjs', 'z'], ['core/scripts/lib/b.test.mjs', 't'],
    ['core/scripts/c.spec.js', 's'], ['core/browser/node_modules/pkg/index.js', 'n'], ['core/.git/HEAD', 'ref'], ['core/.DS_Store', 'ds'], ['references/.DS_Store', 'ds']]) {
    fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), text);
  }
  fs.symlinkSync(path.join(d, 'core/scripts/a.mjs'), path.join(d, 'core/scripts/link.mjs'));
  fs.symlinkSync(path.join(d, 'references'), path.join(d, 'core/refs-link'));
  assert.equal(rr.skillStamp(d).sha, s0);
  fs.writeFileSync(path.join(d, 'core/scripts/tests/x.mjs'), 'changed');
  assert.equal(rr.skillStamp(d).sha, s0, 'only a test file changed');
  // A file outside core/ and references/ (adapters, templates) is not part of the stamp.
  fs.mkdirSync(path.join(d, 'adapters'), { recursive: true }); fs.writeFileSync(path.join(d, 'adapters/README.md'), 'a');
  assert.equal(rr.skillStamp(d).sha, s0);
});
test('C1: the stamp is the same whatever order the files were created in, and a SKILL.md-only skill still stamps', () => {
  const order = Object.keys(STAMP_FILES);
  const a = stampSkill(STAMP_FILES, order);
  const b = stampSkill(STAMP_FILES, [...order].reverse());
  assert.deepEqual(rr.skillStamp(a), rr.skillStamp(b));
  const only = stampSkill({ 'SKILL.md': STAMP_FILES['SKILL.md'] });
  assert.match(rr.skillStamp(only).sha, /^[0-9a-f]{12}$/);
  assert.notEqual(rr.skillStamp(only).sha, rr.skillStamp(a).sha);
});
test('C1: the delivery-orchestrator stamp at HEAD differs from the Task 3 baseline stamp (3499bb1: SKILL.md-only hash fc0a7b772465)', () => {
  const s = rr.skillStamps(SK)['delivery-orchestrator'];
  assert.notEqual(s.sha, 'fc0a7b772465');
  assert.notEqual(s.version, '0.1.0', 'metadata.version was bumped for the Phase 4 driver changes');
  assert.match(rr.skillStamps(SK).implementer.sha, /^[0-9a-f]{12}$/);
});

test('a full pipeline writes one merged record per feature with the spec fields and no event key', () => {
  const e = setup({ 'FEATURE-001': {}, 'FEATURE-002': { deps: 'FEATURE-001' } });
  e.d('init', '--merge', '--note', 'merge them all');
  for (const id of ['FEATURE-001', 'FEATURE-002']) { assert.equal(ship(e, id).json.result, 'passed'); assert.equal(e.d('merge', id).json.state, 'merged'); }
  const recs = records(e);
  assert.equal(recs.length, 2);
  for (const [i, r] of recs.entries()) {
    assert.equal(r.kind, 'factory-run');
    assert.ok(!('event' in r));
    assert.equal(r.feature, `FEATURE-00${i + 1}`);
    assert.equal(r.outcome, 'merged');
    assert.equal(r.tier, 'T2');
    assert.equal(r.ci_runs, 1);
    assert.equal(r.fix_rounds, 0);
    assert.ok(Number.isInteger(r.ci_wait_ms) && r.ci_wait_ms >= 0);
    assert.equal(r.pr, i + 1);
    assert.match(r.base_sha, /^[0-9a-f]{40}$/);
    assert.match(r.merge_sha, /^[0-9a-f]{40}$/);
    assert.equal(r.readiness_level, null);
    assert.ok(Date.parse(r.ts_start) <= Date.parse(r.ts_end));
    assert.ok(r.wall_ms >= 0);
    assert.equal(r.project, siHash(fs.realpathSync(e.work).replace(/[^A-Za-z0-9]/g, '-')));
    assert.match(r.skills['delivery-orchestrator'].version, /^\d+\.\d+\.\d+$/);
    assert.match(r.skills['delivery-orchestrator'].sha, /^[0-9a-f]{12}$/);
    assert.equal(typeof r.run, 'string');
  }
  assert.notEqual(recs[0].merge_sha, recs[1].merge_sha);
  const raw = fs.readFileSync(path.join(e.work, '.skill-runs', 'factory-runs.jsonl'), 'utf8');
  assert.ok(!raw.includes(e.root) && !raw.includes(os.tmpdir()), 'no paths in a record');
  assert.equal(fs.readFileSync(path.join(e.work, '.skill-runs', '.gitignore'), 'utf8'), '*\n');
});

test('a CI failure then a fix records ci_runs 2 and fix_rounds 1 on the merged record', () => {
  const e = setup();
  e.d('init', '--merge', '--note', 'ok');
  e.setGh((s) => { s.checkQueue = [[{ name: 'ci', bucket: 'fail', link: 'http://ci/9' }]]; });
  assert.equal(ship(e, 'FEATURE-001').json.result, 'failed');
  assert.equal(e.d('fix', 'FEATURE-001').code, 0);
  fs.writeFileSync(path.join(e.work, 'src/fix.txt'), 'fix\n'); sh(e.work, 'add', '-A'); sh(e.work, 'commit', '-q', '-m', 'fix: ci');
  assert.equal(e.d('push', 'FEATURE-001').code, 0);
  e.setGh((s) => { s.checkQueue = [[{ name: 'ci', bucket: 'pass', link: 'http://ci/2', state: 'SUCCESS' }]]; });
  assert.equal(e.d('ci', 'FEATURE-001', ...FAST).json.result, 'passed');
  assert.equal(e.d('merge', 'FEATURE-001').json.state, 'merged');
  const recs = records(e);
  assert.deepEqual(recs.map((r) => r.outcome), ['merged']);
  assert.equal(recs[0].ci_runs, 2);
  assert.equal(recs[0].fix_rounds, 1);
});

test('a blocked feature and a dependency-skipped feature each produce a record', () => {
  const e = setup({ 'FEATURE-001': {}, 'FEATURE-002': { deps: 'FEATURE-001' } });
  e.d('init');
  e.d('next');
  assert.equal(e.d('block', 'FEATURE-001', '--reason', 'cannot build /home/u/secret/path').json.state, 'blocked');
  assert.equal(e.d('next').json.done, true); // pickNext skips FEATURE-002
  const recs = records(e);
  assert.deepEqual(recs.map((r) => `${r.feature}:${r.outcome}`), ['FEATURE-001:blocked', 'FEATURE-002:skipped']);
  assert.match(recs[0].reason, /cannot build/);
  assert.ok(!recs[0].reason.includes('/home/u'), 'paths are scrubbed from reasons');
  assert.match(recs[1].reason, /dependency FEATURE-001 is blocked/);
  assert.ok(recs[0].ts_start && recs[0].wall_ms >= 0);
  assert.equal(recs[1].ts_start, null);
  assert.equal(recs[1].wall_ms, null);
});

test('awaiting_human then a person merging it gives two records and latestPerFeature keeps the merged one', () => {
  const e = setup();
  e.d('init'); // merging not authorised: the PR is held for a person
  ship(e, 'FEATURE-001');
  assert.equal(e.d('merge', 'FEATURE-001').code, 2);
  assert.deepEqual(records(e).map((r) => r.outcome), ['awaiting_human']);
  assert.match(records(e)[0].reason, /not authorised/);
  e.setGh((s) => { s.prs[0].state = 'MERGED'; });
  e.d('next'); // refresh discovers the merge
  const recs = records(e);
  assert.deepEqual(recs.map((r) => r.outcome), ['awaiting_human', 'merged']);
  const latest = rr.latestPerFeature(recs);
  assert.equal(latest.length, 1);
  assert.equal(latest[0].outcome, 'merged');
});

test('leaving awaiting_human later does not stretch the record window over the next feature', () => {
  const e = setup({ 'FEATURE-001': {}, 'FEATURE-002': {} });
  e.d('init'); // merging not authorised: FEATURE-001 is held for a person
  ship(e, 'FEATURE-001');
  assert.equal(e.d('merge', 'FEATURE-001').code, 2);
  const held = records(e)[0];
  const n = e.d('next'); assert.equal(n.json.feature.id, 'FEATURE-002', n.out + n.err);
  const startB = Date.parse(JSON.parse(fs.readFileSync(path.join(e.work, '.delivery', 'queue.json'), 'utf8')).features.find((f) => f.id === 'FEATURE-002').ts_start);
  assert.ok(Number.isFinite(startB));
  e.setGh((s) => { s.prs[0].state = 'MERGED'; });
  e.d('next'); // refresh discovers the person's merge of FEATURE-001, while FEATURE-002 is in progress
  const latest = rr.latestPerFeature(records(e)).find((r) => r.feature === 'FEATURE-001');
  assert.equal(latest.outcome, 'merged');
  assert.ok(Date.parse(latest.ts_end) <= startB, `${latest.ts_end} should not be after FEATURE-002 started`);
  assert.equal(latest.ts_end, held.ts_end);
  assert.equal(latest.wall_ms, held.wall_ms);
});

test('an awaiting_human stop from ci (no CI reported) is recorded', () => {
  const e = setup();
  e.d('init');
  e.setGh((s) => { s.required = []; s.checkQueue = [[]]; });
  const r = ship(e, 'FEATURE-001');
  assert.equal(r.json.result, 'unconfirmed');
  const recs = records(e);
  assert.deepEqual(recs.map((x) => x.outcome), ['awaiting_human']);
  assert.equal(recs[0].ci_runs, 1);
});

test('records are not skill events: si export ingests nothing from factory-runs.jsonl', () => {
  const e = setup();
  e.d('init', '--merge', '--note', 'ok');
  ship(e, 'FEATURE-001'); e.d('merge', 'FEATURE-001');
  assert.equal(records(e).length, 1);
  const lines = fs.readFileSync(path.join(e.work, '.skill-runs', 'factory-runs.jsonl'), 'utf8');
  fs.writeFileSync(path.join(e.work, '.skill-runs', 'only.jsonl'), '');
  fs.rmSync(path.join(e.work, '.skill-runs', 'delivery-orchestrator.jsonl'), { force: true }); // leave only factory-runs.jsonl
  fs.rmSync(path.join(e.work, '.skill-runs', 'only.jsonl'));
  const r = spawnSync('node', [SI, 'export', '--dir', e.work, '--json', '--projects-dir', path.join(e.root, 'no-projects')], { encoding: 'utf8', env: { ...process.env, FACTORY_HOME: path.join(e.root, 'fhome') } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).runs, [], 'no events came from factory-runs.jsonl');
  assert.equal(fs.readFileSync(path.join(e.work, '.skill-runs', 'factory-runs.jsonl'), 'utf8'), lines, 'export never edits the records');
});

test('two inits in one repo give different run ids, so records of separate runs never share a key', () => {
  const e = setup();
  e.d('init'); e.d('next'); e.d('block', 'FEATURE-001', '--reason', 'first');
  e.d('reset', '--yes');
  e.d('init'); e.d('next'); e.d('block', 'FEATURE-001', '--reason', 'second');
  const recs = records(e);
  assert.equal(recs.length, 2);
  assert.notEqual(recs[0].run, recs[1].run);
  assert.equal(rr.latestPerFeature(recs).length, 2);
});

test('a reason is a short category: command output and free text after the first colon never reach a record', () => {
  const e = setup();
  e.d('init', '--merge', '--note', 'ok');
  ship(e, 'FEATURE-001');
  e.setGh((s) => { s.mergeRefuse = 'ghp_SECRET0123456789abcdef token=hunter2'; });
  const m = e.d('merge', 'FEATURE-001');
  assert.match(m.json.reason, /hunter2/, 'the console still shows the full reason');
  e.d('block', 'FEATURE-001', '--reason', 'gave up: password=hunter2 ' + 'x'.repeat(300));
  const recs = records(e);
  assert.deepEqual(recs.map((r) => r.outcome), ['awaiting_human', 'skipped']);
  assert.equal(recs[0].reason, 'gh pr merge refused');
  assert.equal(recs[1].reason, 'gave up');
  assert.ok(!JSON.stringify(recs).includes('hunter2') && !JSON.stringify(recs).includes('SECRET'));
  assert.ok(recs.every((r) => r.reason.length <= 80));
});

test('.skill-runs as a symlink: nothing is written through it', () => {
  const e = setup();
  const target = path.join(e.root, 'elsewhere'); fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(e.work, '.skill-runs'));
  sh(e.work, 'add', '-A'); sh(e.work, 'commit', '-q', '-m', 'a cloned repo that ships .skill-runs as a symlink');
  e.d('init', '--merge', '--note', 'ok');
  ship(e, 'FEATURE-001'); assert.equal(e.d('merge', 'FEATURE-001').json.state, 'merged');
  assert.deepEqual(fs.readdirSync(target), []);
  // and a symlinked jsonl file is refused too
  const e2 = setup();
  fs.mkdirSync(path.join(e2.work, '.skill-runs'));
  const victim = path.join(e2.root, 'victim.txt'); fs.writeFileSync(victim, 'keep\n');
  fs.symlinkSync(victim, path.join(e2.work, '.skill-runs', 'factory-runs.jsonl'));
  sh(e2.work, 'add', '-A'); sh(e2.work, 'commit', '-q', '-m', 'shipped symlink');
  e2.d('init', '--merge', '--note', 'ok');
  ship(e2, 'FEATURE-001'); assert.equal(e2.d('merge', 'FEATURE-001').json.state, 'merged');
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep\n');
});

// ---- Task 10: driver-mode records live under FACTORY_HOME/records ----
function driver(e) {
  const queue = path.join(e.root, 'fhome', 'queues', 'o__r.json');
  const env = { ...process.env, ...GENV.get(e.work), PATH: `${path.join(e.root, 'bin')}${path.delimiter}${process.env.PATH}`, FAKE_GH_STATE: path.join(e.root, 'gh-state.json'), SKILL_RUNLOG: 'off', FACTORY_HOME: path.join(e.root, 'fhome'), DELIVER_QUEUE: queue };
  const d = (...a) => { const r = spawnSync('node', [DELIVER, ...a, '--dir', e.work], { encoding: 'utf8', env }); let json; try { json = JSON.parse(r.stdout); } catch { /* not json */ } return { code: r.status, out: r.stdout, err: r.stderr, json }; };
  return { d };
}
function driverShip(e, dd) {
  assert.equal(dd.d('init', '--merge', '--note', 'ok').code, 0);
  assert.equal(dd.d('next').json.feature.id, 'FEATURE-001');
  build(e, 'FEATURE-001');
  assert.equal(dd.d('built', 'FEATURE-001', '--tier', 'T2').code, 0);
  assert.equal(dd.d('pr', 'FEATURE-001', '--title', 'feat: x thing', '--body-file', body(e)).code, 0);
  assert.equal(dd.d('ci', 'FEATURE-001', ...FAST).json.result, 'passed');
  return dd.d('merge', 'FEATURE-001');
}
const recFile = (e) => path.join(e.root, 'fhome', 'records', 'o__r.jsonl');

test('driver mode writes records under FACTORY_HOME/records and not under .skill-runs; the folder is private', () => {
  const e = setup();
  const m = driverShip(e, driver(e));
  assert.equal(m.json.state, 'merged', m.out + m.err);
  assert.ok(!fs.existsSync(path.join(e.work, '.skill-runs', 'factory-runs.jsonl')));
  const lines = fs.readFileSync(recFile(e), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines.at(-1).outcome, 'merged');
  assert.deepEqual([lines.at(-1).tokens_by_role, lines.at(-1).budget_hit, lines.at(-1).stopped_by_user, lines.at(-1).interruptions], [{}, false, false, []]);
  assert.equal(fs.statSync(path.dirname(recFile(e))).mode & 0o077, 0);
});

test('interactive mode still writes .skill-runs/factory-runs.jsonl and nothing under FACTORY_HOME/records', () => {
  const e = setup();
  e.d('init', '--merge', '--note', 'ok');
  assert.equal(ship(e, 'FEATURE-001').json.result, 'passed');
  assert.equal(e.d('merge', 'FEATURE-001').json.state, 'merged');
  assert.equal(records(e).at(-1).outcome, 'merged');
  assert.ok(!fs.existsSync(path.join(e.root, 'fhome', 'records')));
});

test('a symlinked records file is refused: the target is untouched and the run still completes', () => {
  const e = setup();
  const target = path.join(e.root, 'victim.jsonl'); fs.writeFileSync(target, 'keep\n');
  fs.mkdirSync(path.dirname(recFile(e)), { recursive: true }); fs.symlinkSync(target, recFile(e));
  assert.equal(driverShip(e, driver(e)).json.state, 'merged');
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep\n');
});

test('a symlinked records directory is refused', () => {
  const e = setup();
  const elsewhere = path.join(e.root, 'elsewhere'); fs.mkdirSync(elsewhere);
  fs.mkdirSync(path.join(e.root, 'fhome'), { recursive: true }); fs.symlinkSync(elsewhere, path.join(e.root, 'fhome', 'records'));
  assert.equal(driverShip(e, driver(e)).json.state, 'merged');
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test('appendRecordTo refuses a symlink and appends otherwise', () => {
  const d = tmpDir('art-'); const f = path.join(d, 'records', 'k.jsonl');
  assert.equal(rr.appendRecordTo(f, { a: 1 }), true); assert.equal(rr.appendRecordTo(f, { a: 2 }), true);
  assert.equal(fs.readFileSync(f, 'utf8'), '{"a":1}\n{"a":2}\n');
  const l = path.join(d, 'records', 'l.jsonl'); fs.symlinkSync(f, l);
  assert.equal(rr.appendRecordTo(l, { a: 3 }), false);
  assert.equal(fs.readFileSync(f, 'utf8'), '{"a":1}\n{"a":2}\n');
});

test('usage fields: per-role sums, cost, a budget hold that was continued, and metadata only', () => {
  const sess = (role, n, cost) => ({ role, id: `s-${n}`, in: 10 * n, out: n, cache_create: 2, cache_read: 3, turns: n, cost_usd: cost });
  const f = { id: 'F', state: 'merged', sessions: [sess('builder', 1, 0.5), sess('builder', 2, 0.25), sess('evaluator', 1, null)],
    interrupted: { kind: 'budget', step: 'build', ts: 'x' },
    interruptions: [{ kind: 'budget', step: 'build', minutes_waited: 0, method: 'continue_brief', note: '/Users/x/secret' }] };
  const r = rr.buildRecord({ q: {}, f, run: 'r', project: 'p', skills: {} });
  assert.deepEqual(r.tokens_by_role, { builder: 10 + 1 + 5 + 20 + 2 + 5, evaluator: 10 + 1 + 5 });
  assert.deepEqual(r.turns_by_role, { builder: 3, evaluator: 1 });
  assert.deepEqual(r.cost_usd_by_role, { builder: 0.75 });
  assert.equal(r.budget_hit, true);
  assert.deepEqual(r.interruptions, [{ kind: 'budget', step: 'build', minutes_waited: 0, method: 'continue_brief' }]);
  assert.equal(r.stopped_by_user, false);
  assert.ok(!JSON.stringify(r).includes('secret'));
  // still held for a budget
  const h = rr.buildRecord({ q: {}, f: { id: 'F', state: 'awaiting_human', hold_kind: 'budget', budget_hold: { from: 'building' } }, run: 'r', project: 'p', skills: {} });
  assert.equal(h.budget_hit, true); assert.ok(!('cost_usd_by_role' in h));
});

test('an interrupted-by-stop feature records stopped_by_user; other interruptions do not', () => {
  const base = { id: 'F', state: 'awaiting_human' };
  const a = rr.buildRecord({ q: {}, f: { ...base, interrupted: { kind: 'stop', step: 'build' } }, run: 'r', project: 'p', skills: {} });
  assert.equal(a.stopped_by_user, true);
  const b = rr.buildRecord({ q: {}, f: { ...base, interruptions: [{ kind: 'stop', step: 'fix', minutes_waited: 0, method: 'continue_brief' }] }, run: 'r', project: 'p', skills: {} });
  assert.equal(b.stopped_by_user, true);
  const c = rr.buildRecord({ q: {}, f: { ...base, interruptions: [{ kind: 'stop', step: 'fix', minutes_waited: 0 }, { kind: 'rate_limit', step: 'fix', minutes_waited: 7, method: 'continue_brief' }] }, run: 'r', project: 'p', skills: {} });
  assert.equal(c.stopped_by_user, false); assert.equal(c.budget_hit, false); assert.equal(c.interruptions[1].minutes_waited, 7);
});

// ---- Phase 4 attribution fields (brief, continue, model, scenario, criteria_count) ----------------------------------------------------
const sess4 = (role, over = {}) => ({ role, id: 's-1', in: 1, out: 2, cache_create: 3, cache_read: 4, turns: 5, ...over });

test('attribution: valid brief, continue, model and scenario are kept; each invalid one is dropped and the session stays', () => {
  const f = { id: 'F', state: 'merged', sessions: [
    sess4('builder', { brief: 'symptom_fix', continue: true, model: 'claude-sonnet-5[1m]' }),
    sess4('builder', { id: 's-2', brief: 'rm -rf', continue: 'yes', model: '../x' }),
    sess4('evaluator', { id: 's-3', scenario: 'S-12', model: 'm1' }),
    sess4('evaluator', { id: 's-4', scenario: 'S-1; x' }),
  ] };
  const ss = rr.buildRecord({ q: {}, f, run: 'r', project: 'p', skills: {} }).sessions;
  assert.equal(ss.length, 4);
  assert.deepEqual(ss[0], { role: 'builder', id: 's-1', in: 1, out: 2, cache_create: 3, cache_read: 4, turns: 5, brief: 'symptom_fix', continue: true, model: 'claude-sonnet-5[1m]' });
  assert.deepEqual(ss[1], { role: 'builder', id: 's-2', in: 1, out: 2, cache_create: 3, cache_read: 4, turns: 5 });
  assert.equal(ss[2].scenario, 'S-12'); assert.equal(ss[2].model, 'm1');
  assert.deepEqual(ss[3], { role: 'evaluator', id: 's-4', in: 1, out: 2, cache_create: 3, cache_read: 4, turns: 5 });
  // brief and continue are builder-only, scenario evaluator-only
  const x = rr.buildRecord({ q: {}, f: { id: 'F', state: 'merged', sessions: [sess4('author', { brief: 'build', continue: true, scenario: 'S-1' })] }, run: 'r', project: 'p', skills: {} }).sessions[0];
  assert.deepEqual(Object.keys(x).sort(), ['cache_create', 'cache_read', 'id', 'in', 'out', 'role', 'turns']);
});

test('attribution: criteria_count is an integer 0-1000, else null; no prompt, path or command text reaches the record', () => {
  const b = (f) => rr.buildRecord({ q: {}, f: { id: 'F', state: 'merged', ...f }, run: 'r', project: 'p', skills: {} });
  assert.equal(b({ criteria_count: 5 }).criteria_count, 5);
  assert.equal(b({ criteria_count: 0 }).criteria_count, 0);
  assert.equal(b({}).criteria_count, null);
  for (const v of [-1, 1001, 1.5, '3', null, NaN]) assert.equal(b({ criteria_count: v }).criteria_count, null, String(v));
  const r = b({ sessions: [sess4('builder', { brief: 'ci_fix', model: 'm1', prompt: 'SECRET PROMPT', cwd: '/Users/x/p', argv: ['rm', '-rf'] })] });
  assert.ok(!/SECRET|\/Users|rm -rf/.test(JSON.stringify(r)));
});

test('attribution: builder sessions written by the driver carry brief, continue and model, and the merged record keeps them', (t) => {
  const w = ready(t, { specs: { 'FEATURE-001': 'Items one' }, fake: { plan: { 'FEATURE-001': [
    { files: { 'src/x.wip': 'x\n' }, status: 'error' }, { ...good('FEATURE-001'), require_files: ['src/x.wip'] }] } } });
  assert.equal(w.factory(['run']).code, 2); // interrupted: the next run continues from the branch
  assert.equal(w.factory(['run']).code, 0);
  const ss = w.queue().features[0].sessions.filter((s) => s.role === 'builder');
  assert.deepEqual(ss.map((s) => [s.brief, s.continue, s.model]), [['build', false, 'claude-test'], ['build', true, 'claude-test']]);
  const rec = w.records().find((r) => r.feature === 'FEATURE-001' && r.outcome === 'merged');
  assert.deepEqual(rec.sessions.filter((s) => s.role === 'builder').map((s) => [s.brief, s.continue, s.model]), [['build', false, 'claude-test'], ['build', true, 'claude-test']]);
});

test('attribution: usageEntry extras cannot override role, id or counts', async () => {
  const FX = await import(path.join(SK, 'core', 'scripts', 'factory.mjs'));
  const e = FX.usageEntry('builder', { sessionId: 'sess-9', usage: { in: 1, out: 2, cache_create: 3, cache_read: 4 }, turns: 2 }, { role: 'author', id: 'x', in: 99, brief: 'ci_fix' });
  assert.deepEqual([e.role, e.id, e.in, e.brief], ['builder', 'sess-9', 1, 'ci_fix']);
});

test('attribution: deliver init stores criteria_count per queued feature; a merged record carries it; a legacy feature has null', () => {
  const rows = (n) => Array.from({ length: n }, (_, i) => `| AC-${i + 1} | Given a When b Then c${i} |`).join('\n');
  const specN = (id, n) => `---\ntype: feature-spec\nid: ${id}\nopportunity: OPP-001\nstatus: ready\n---\n# ${id}\n\n## Acceptance criteria\n\n| ID | Criterion |\n|---|---|\n${rows(n)}\n`;
  const e = setup({ 'FEATURE-001': {}, 'FEATURE-002': {} });
  for (const [id, n] of [['FEATURE-001', 3], ['FEATURE-002', 5]]) fs.writeFileSync(path.join(e.work, `.product/features/${id}.md`), specN(id, n));
  sh(e.work, 'add', '-A'); sh(e.work, 'commit', '-q', '-m', 'specs'); sh(e.work, 'push', '-q', 'origin', 'main');
  assert.equal(e.d('init', '--merge', '--note', 'go').code, 0);
  const qp = path.join(e.work, '.delivery', 'queue.json');
  const qf = JSON.parse(fs.readFileSync(qp, 'utf8'));
  assert.deepEqual(qf.features.map((f) => f.criteria_count), [3, 5]);
  delete qf.features[1].criteria_count; // a queue written before Phase 4
  fs.writeFileSync(qp, JSON.stringify(qf));
  for (const id of ['FEATURE-001', 'FEATURE-002']) { assert.equal(ship(e, id).json.result, 'passed'); assert.equal(e.d('merge', id).json.state, 'merged'); }
  assert.deepEqual(records(e).map((r) => r.criteria_count), [3, null]);
});

test('models: the configured per-role models are recorded, each validated on its own; none configured is an empty object', () => {
  const f = { id: 'F', state: 'merged' };
  const build = (policy) => rr.buildRecord({ q: { policy }, f, run: 'r', project: 'p', skills: {} });
  assert.deepEqual(build({ verification: { model: { builder: 'claude-opus-5', author: 'claude-haiku-5', evaluator: 'claude-sonnet-5[1m]' } } }).models, { builder: 'claude-opus-5', author: 'claude-haiku-5', evaluator: 'claude-sonnet-5[1m]' });
  assert.deepEqual(build({ verification: { model: { builder: 'claude-opus-5', author: null, evaluator: '' } } }).models, { builder: 'claude-opus-5' });
  for (const bad of ['../etc/passwd', 'a b', 'x;builder=y', 7, {}, ['a'], 'x'.repeat(81), '/Users/alice/k']) assert.deepEqual(build({ verification: { model: { builder: bad, author: 'claude-haiku-5' } } }).models, { author: 'claude-haiku-5' }, String(bad));
  for (const none of [undefined, null, {}, { verification: null }, { verification: { model: 'x' } }, { verification: { model: [] } }]) assert.deepEqual(build(none).models, {});
  assert.deepEqual(rr.buildRecord({ q: {}, f, run: 'r', project: 'p', skills: {} }).models, {});
  assert.ok(!JSON.stringify(build({ verification: { model: { builder: '../etc/passwd' } } })).includes('passwd'));
});
