// Phase 4 Task 8: the token estimate in `deliver init --dry-run`. The records file under FACTORY_HOME is untrusted input.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, tmpDir } from './helpers.mjs';

const SK = path.join(REPO, 'skills', 'delivery-orchestrator');
const DELIVER = path.join(SK, 'core', 'scripts', 'deliver.mjs');
const FAKE = path.join(REPO, 'tests', 'validation', 'fixtures-gh', 'gh.mjs');
const E = await import(path.join(SK, 'core', 'scripts', 'lib', 'estimate.mjs'));

const rec = (i, o = {}) => ({
  kind: 'factory-run', run: `r${i}`, feature: `FEATURE-9${String(i).padStart(2, '0')}`, verdict: 'pass', criteria_count: 2,
  sessions: [{ role: 'builder', in: 100, out: 50, cache_create: 50, cache_read: 9e6, turns: 3 }], author_tokens: null, ...o,
});
const withTokens = (n) => ({ sessions: [{ role: 'builder', in: n, out: 0, cache_create: 0, cache_read: 0, turns: 1 }] });
// 4 records per bucket: S (2 criteria) 100..400, M (5) 1000..4000, L (9) 10000..40000
const twelve = () => [[2, 100], [5, 1000], [9, 10000]].flatMap(([c, base], b) => [1, 2, 3, 4].map((k) => rec(b * 4 + k, { criteria_count: c, ...withTokens(base * k) })));
const Q = (id, criteria_count) => ({ id, criteria_count });

test('sizeBucket: S to 3, M 4-7, L 8 and up, null stays null', () => {
  assert.deepEqual([0, 3, 4, 7, 8, 40, null].map(E.sizeBucket), ['S', 'S', 'M', 'M', 'L', 'L', null]);
});

test('featureTokens: non-author sessions plus author_tokens, never cache_read; null on a count over 1e9', () => {
  assert.equal(E.featureTokens(rec(1)), 200);
  assert.equal(E.featureTokens(rec(1, { author_tokens: 30, sessions: [{ role: 'builder', in: 10, out: 0, cache_create: 0 }, { role: 'author', in: 999, out: 0, cache_create: 0 }] })), 40);
  assert.equal(E.featureTokens(rec(1, withTokens(1e15))), null);
  assert.equal(E.featureTokens(rec(1, { author_tokens: 2e9 })), null);
  assert.equal(E.featureTokens(rec(1, { sessions: [{ role: 'builder', in: -1, out: 0, cache_create: 0 }] })), null);
  assert.equal(E.featureTokens(rec(1, { sessions: [{ role: 'builder', in: 'x', out: 0, cache_create: 0 }] })), null);
});

test('estimate: 12 merged records give the per-bucket median and p90 (nearest rank)', () => {
  const r = E.estimate(twelve(), [Q('FEATURE-001', 2), Q('FEATURE-002', 5), Q('FEATURE-003', 9)], 3e6);
  assert.equal(r.merged_records, 12);
  assert.deepEqual(r.features.map((f) => [f.id, f.bucket, f.n, f.median, f.p90, f.fallback]), [
    ['FEATURE-001', 'S', 4, 250, 400, false], ['FEATURE-002', 'M', 4, 2500, 4000, false], ['FEATURE-003', 'L', 4, 25000, 40000, false]]);
  assert.equal(r.total_median, 27750);
  assert.deepEqual(r.over_budget, []);
  assert.equal(r.note, null);
});

const split = (b, ev) => ({ sessions: [{ role: 'builder', in: b, out: 0, cache_create: 0 }, { role: 'evaluator', in: ev, out: 0, cache_create: 0 }] });
test('estimate: over_budget uses the builder p90 (the scope budgets.feature.tokens enforces); total stays informative', () => {
  const small = [1, 2, 3, 4].map((k) => rec(k, split(1000, 9000)));
  const a = E.estimate(small, [Q('FEATURE-001', 2)], 5000);
  assert.deepEqual([a.features[0].builder_median, a.features[0].builder_p90, a.features[0].median, a.features[0].p90, a.features[0].fallback], [1000, 1000, 10000, 10000, false]);
  assert.deepEqual(a.over_budget, [], 'large evaluator tokens must not warn');
  const big = [1, 2, 3, 4].map((k) => rec(k, split(9000, 10)));
  assert.deepEqual(E.estimate(big, [Q('FEATURE-001', 2)], 5000).over_budget, ['FEATURE-001'], 'large builder tokens must warn');
  assert.match(E.BASIS, /builder/);
});
test('estimate: builder figures are cumulative across attempts and a feature with an invalid builder count is dropped', () => {
  const recs = [1, 2, 3].map((k) => rec(k, split(100, 5)));
  recs.push(rec(10, { feature: 'FEATURE-990', run: 'a', verdict: 'fail', ...split(400, 0) }), rec(11, { feature: 'FEATURE-990', run: 'b', ...split(100, 0) }), rec(12, split(1e15, 0)));
  const r = E.estimate(recs, [Q('FEATURE-001', 2)], 5000);
  assert.equal(r.merged_records, 4); assert.equal(r.features[0].builder_p90, 500);
});

test('estimate: a bucket with 2 records falls back to all records', () => {
  const recs = twelve().filter((x) => x.criteria_count !== 9 || x.run === 'r9' || x.run === 'r10');
  const r = E.estimate(recs, [Q('FEATURE-003', 9), Q('FEATURE-001', 2)], 3e6);
  const l = r.features.find((f) => f.id === 'FEATURE-003');
  assert.equal(l.fallback, true); assert.equal(l.n, 10);
  assert.equal(r.features.find((f) => f.id === 'FEATURE-001').fallback, false);
});

test('estimate: over_budget lists ids whose p90 exceeds the budget; fewer than 3 records gives no estimate', () => {
  const r = E.estimate(twelve(), [Q('FEATURE-001', 2), Q('FEATURE-003', 9)], 30000);
  assert.deepEqual(r.over_budget, ['FEATURE-003']);
  const few = E.estimate(twelve().slice(0, 2), [Q('FEATURE-001', 2)], 3e6);
  assert.equal(few.note, 'no estimate: 2 verified record(s)');
  assert.equal(few.features[0].median, null); assert.equal(few.total_median, null);
});

test('estimate: retries of a feature are summed (cumulative) and count as pass when the last attempt passed; failed last attempt is left out', () => {
  const recs = [...twelve(), rec(50, { feature: 'FEATURE-950', run: 'a', verdict: 'fail', criteria_count: 2, ...withTokens(5000) }), rec(51, { feature: 'FEATURE-950', run: 'b', criteria_count: 2, ...withTokens(300) }),
    rec(52, { feature: 'FEATURE-951', run: 'a', criteria_count: 2, ...withTokens(100) }), rec(53, { feature: 'FEATURE-951', run: 'b', verdict: 'fail', criteria_count: 2, ...withTokens(100) })];
  const r = E.estimate(recs, [Q('FEATURE-001', 2)], 3e6);
  assert.equal(r.merged_records, 13);
  assert.equal(r.features[0].n, 5);
  assert.equal(r.features[0].p90, 5300);
});

test('estimate: a record with a count over 1e9 is skipped, never summed', () => {
  const r = E.estimate([...twelve(), rec(60, withTokens(1e15))], [Q('FEATURE-001', 2)], 3e6);
  assert.equal(r.merged_records, 12);
  assert.equal(r.features[0].p90, 400);
});

test('estimate: only the newest 500 passes are used', () => {
  const recs = Array.from({ length: 600 }, (_, i) => rec(i, { feature: `FEATURE-${i + 1}`, run: `r${i}`, ...withTokens(i < 100 ? 7777 : 10) }));
  const r = E.estimate(recs, [Q('FEATURE-1', 2)], 3e6);
  assert.equal(r.merged_records, 500); assert.equal(r.features[0].p90, 10);
});

test('readDriverRecords: a partial last line (no newline, cut mid-record) is skipped', () => {
  const d = tmpDir('est-'); const f = path.join(d, 'records', 'o__r.jsonl'); fs.mkdirSync(path.dirname(f));
  fs.writeFileSync(f, `${JSON.stringify(rec(1))}\n${JSON.stringify(rec(2)).slice(0, 40)}`);
  assert.equal(E.readDriverRecords(f).records.length, 1);
});

test('readDriverRecords: skips bad lines, __proto__ keys and non-objects; refuses a symlinked file or parent, a FIFO, a big file', () => {
  const d = tmpDir('est-');
  const f = path.join(d, 'records', 'o__r.jsonl'); fs.mkdirSync(path.dirname(f));
  fs.writeFileSync(f, ['not json', '[1]', '"s"', 'null', JSON.stringify(rec(1)), '{"__proto__":{"verdict":"pass"},"kind":"factory-run","feature":"FEATURE-5","run":"x"}'].join('\n'));
  const r = E.readDriverRecords(f);
  assert.equal(r.problem, null); assert.equal(r.records.length, 2);
  assert.equal(({}).verdict, undefined);
  assert.deepEqual(E.readDriverRecords(path.join(d, 'records', 'none.jsonl')).records, []);
  const lnk = path.join(d, 'records', 'link.jsonl'); fs.symlinkSync(f, lnk);
  assert.ok(E.readDriverRecords(lnk).problem); assert.deepEqual(E.readDriverRecords(lnk).records, []);
  fs.symlinkSync(path.join(d, 'records'), path.join(d, 'rl'));
  assert.ok(E.readDriverRecords(path.join(d, 'rl', 'o__r.jsonl')).problem);
  const fifo = path.join(d, 'records', 'fifo.jsonl'); spawnSync('mkfifo', [fifo]);
  // in a child with a timeout: if the non-regular-file guard is ever removed this fails cleanly instead of hanging the suite
  const child = spawnSync('node', ['--input-type=module', '-e', `import(${JSON.stringify(path.join(SK, 'core', 'scripts', 'lib', 'estimate.mjs'))}).then((m) => { const r = m.readDriverRecords(${JSON.stringify(fifo)}); process.exit(r.problem && !r.records.length ? 0 : 3); })`], { timeout: 10000 });
  assert.equal(child.status, 0, 'a FIFO is refused without blocking');
  const big = path.join(d, 'records', 'big.jsonl'); fs.closeSync(fs.openSync(big, 'w')); fs.truncateSync(big, 20 * 1024 * 1024);
  assert.ok(E.readDriverRecords(big).problem);
});

// ---- the CLI --------------------------------------------------------------------------------------------------------
const sh = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, ...GENV } }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
let GENV = {};
const specOf = (id, n) => `---\ntype: feature-spec\nid: ${id}\nopportunity: OPP-001\nstatus: ready\n---\n# Feature ${id}\n\n## Acceptance criteria\n\n| ID | Criterion |\n|---|---|\n${Array.from({ length: n }, (_, i) => `| AC-${i + 1} | c${i} |`).join('\n')}\n`;
function setup({ config = { protected_branches: [] } } = {}) {
  const root = tmpDir('est-cli-'); const origin = path.join(root, 'origin.git'); const work = path.join(root, 'work'); const bin = path.join(root, 'bin');
  fs.mkdirSync(bin); fs.copyFileSync(FAKE, path.join(bin, 'gh.mjs'));
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec node "${path.join(bin, 'gh.mjs')}" "$@"\n`, { mode: 0o755 });
  GENV = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_0: 'git@github.com:o/r.git' };
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin); sh(root, 'clone', '-q', origin, work);
  for (const [k, v] of [['user.email', 't@x'], ['user.name', 't']]) sh(work, 'config', k, v);
  sh(work, 'remote', 'set-url', 'origin', 'git@github.com:o/r.git');
  fs.mkdirSync(path.join(work, '.product/features'), { recursive: true });
  fs.writeFileSync(path.join(work, '.product/features/FEATURE-001.md'), specOf('FEATURE-001', 2));
  fs.writeFileSync(path.join(work, '.product/delivery.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(work, 'README.md'), 'hi\n');
  sh(work, 'checkout', '-q', '-b', 'main'); sh(work, 'add', '-A'); sh(work, 'commit', '-q', '-m', 'init'); sh(work, 'push', '-q', '-u', 'origin', 'main');
  const state = path.join(root, 'gh-state.json');
  fs.writeFileSync(state, JSON.stringify({ origin, prs: [], calls: [], required: [{ name: 'ci', bucket: 'pass' }], checkQueue: [] }));
  const fh = path.join(root, 'fhome');
  const env = { ...process.env, ...GENV, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_GH_STATE: state, SKILL_RUNLOG: 'off', FACTORY_HOME: fh };
  const run = () => { const r = spawnSync('node', [DELIVER, 'init', '--dry-run', '--dir', work], { encoding: 'utf8', env, timeout: 30000, killSignal: 'SIGKILL' }); let json; try { json = JSON.parse(r.stdout); } catch { /* */ } return { code: r.status, err: r.stderr, out: r.stdout, json }; };
  return { root, work, fh, run, file: path.join(fh, 'records', 'o__r.jsonl') };
}
const put = (e, lines) => { fs.mkdirSync(path.dirname(e.file), { recursive: true }); fs.writeFileSync(e.file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n'); };
const clean = (r) => { assert.equal(r.code, 0, r.err); assert.ok(r.json, r.out); assert.doesNotMatch(r.err, /\n\s+at /); return r.json; };

test('init --dry-run: estimate from the driver records, budget_tokens from the config, a warning for an over-budget id', () => {
  const e = setup({ config: { protected_branches: [], budgets: { feature: { tokens: 10000 } } } });
  put(e, twelve());
  const j = clean(e.run());
  assert.equal(j.estimate.budget_tokens, 10000);
  assert.equal(j.estimate.features[0].id, 'FEATURE-001');
  assert.equal(j.estimate.features[0].bucket, 'S'); assert.equal(j.estimate.features[0].median, 250);
  assert.equal(j.estimate.basis.length > 0, true);
  assert.deepEqual(j.estimate.over_budget, []);
  const e2 = setup({ config: { protected_branches: [], budgets: { feature: { tokens: 10000 } } } });
  put(e2, twelve().map((r) => ({ ...r, ...withTokens(r.sessions[0].in * 100) })));
  const j2 = clean(e2.run());
  assert.deepEqual(j2.estimate.over_budget, ['FEATURE-001']);
  assert.ok(j2.warnings.some((w) => /FEATURE-001/.test(w) && /10000/.test(w)));
});

test('init --dry-run: a planted .skill-runs/factory-runs.jsonl in the repo does not influence the estimate', () => {
  const e = setup(); put(e, twelve());
  const before = clean(e.run()).estimate;
  fs.mkdirSync(path.join(e.work, '.skill-runs'), { recursive: true });
  fs.writeFileSync(path.join(e.work, '.skill-runs', 'factory-runs.jsonl'), Array.from({ length: 20 }, (_, i) => JSON.stringify(rec(70 + i, withTokens(9e8)))).join('\n') + '\n');
  sh(e.work, 'add', '-f', '-A'); sh(e.work, 'commit', '-q', '-m', 'planted');
  assert.deepEqual(clean(e.run()).estimate, before);
});

test('init --dry-run never dies on a hostile or missing records file (Review Focus 5)', () => {
  const cases = {
    'no file': () => {},
    'empty file': (e) => put(e, []),
    'symlinked file': (e) => { put(e, twelve()); const real = `${e.file}.real`; fs.renameSync(e.file, real); fs.symlinkSync(real, e.file); },
    'symlinked parent': (e) => { put(e, twelve()); const rd = path.dirname(e.file); fs.renameSync(rd, `${rd}-real`); fs.symlinkSync(`${rd}-real`, rd); },
    '20 MB file': (e) => { put(e, []); fs.truncateSync(e.file, 20 * 1024 * 1024); },
    'fifo': (e) => { fs.mkdirSync(path.dirname(e.file), { recursive: true }); spawnSync('mkfifo', [e.file]); },
    'pre-phase-4 records': (e) => put(e, twelve().map((r) => { const { criteria_count, ...rest } = r; return rest; })),
    'in 1e15': (e) => put(e, [...twelve(), rec(80, withTokens(1e15))]),
    'garbage and proto': (e) => put(e, ['{{{', '[]', '{"__proto__":{"x":1},"kind":"factory-run","feature":"FEATURE-1","run":"r","verdict":"pass","sessions":"no"}', '\u0000\u0001']),
    'dir instead of file': (e) => fs.mkdirSync(e.file, { recursive: true }),
  };
  for (const [name, mk] of Object.entries(cases)) {
    const e = setup(); mk(e);
    const j = clean(e.run());
    assert.ok(j.estimate, name);
    assert.ok(j.estimate.note !== null || j.estimate.features.every((f) => f.fallback || f.median !== null), name);
    if (name === 'in 1e15') assert.equal(j.estimate.merged_records, 12);
    if (name === 'pre-phase-4 records') assert.ok(j.estimate.features[0].median !== null);
    if (['no file', 'empty file', 'symlinked file', 'symlinked parent', '20 MB file', 'fifo', 'garbage and proto', 'dir instead of file'].includes(name)) assert.ok(j.estimate.note, name);
  }
});

test('init --dry-run: output holds nothing from record text', () => {
  const e = setup();
  put(e, [...twelve(), rec(90, { feature: 'FEATURE-001\u001b[31mEVIL', reason: 'SECRET-TEXT', verdict: 'pass', ...withTokens(5) }), { kind: 'factory-run', run: 'q', feature: 'SECRET-FEATURE', verdict: 'pass', criteria_count: 2, note: 'SECRET-TEXT', ...withTokens(5) }]);
  const r = e.run(); clean(r);
  assert.doesNotMatch(r.out + r.err, /SECRET|EVIL/);
});

test('init --dry-run writes nothing under FACTORY_HOME (no file, no folder)', () => {
  const e = setup(); assert.ok(!fs.existsSync(e.fh));
  clean(e.run()); assert.ok(!fs.existsSync(e.fh));
  put(e, twelve());
  const snap = () => fs.readdirSync(e.fh, { recursive: true }).map((n) => `${n}:${fs.statSync(path.join(e.fh, n)).mtimeMs}`).sort().join('|');
  const before = snap(); clean(e.run()); assert.equal(snap(), before);
});

test('init --dry-run: the warning names the builder p90, the total p90, the sample size and the fallback; small samples say maximum', () => {
  const e = setup({ config: { protected_branches: [], budgets: { feature: { tokens: 10000 } } } });
  put(e, [1, 2, 3, 4].map((k) => rec(k, split(50000, 10))));
  const j = clean(e.run());
  assert.deepEqual(j.estimate.over_budget, ['FEATURE-001']);
  const w = j.warnings.find((x) => /^estimate:/.test(x));
  assert.match(w, /evaluator and author tokens included in the total only/); assert.match(w, /builder p90 50000/); assert.match(w, /total p90 50010/); assert.match(w, /4 verified features of this size/); assert.match(w, /maximum of 4/);
  const e2 = setup({ config: { protected_branches: [], budgets: { feature: { tokens: 10000 } } } });
  put(e2, [1, 2].map((k) => rec(k, split(50000, 10))).concat(rec(3, { criteria_count: 9, ...split(50000, 10) })));
  assert.match(clean(e2.run()).warnings.find((x) => /^estimate:/.test(x)), /3 verified features, any size/);
  const e3 = setup({ config: { protected_branches: [], budgets: { feature: { tokens: 10000 } } } });
  put(e3, [1, 2, 3, 4].map((k) => rec(k, split(100, 90000))));
  assert.ok(!clean(e3.run()).warnings.some((x) => /^estimate:/.test(x)), 'evaluator tokens alone never warn');
});

test('init --dry-run: HELP and run-control.md describe the estimate', () => {
  const help = spawnSync('node', [DELIVER, 'help'], { encoding: 'utf8' }).stdout;
  assert.match(help, /estimate/);
  assert.match(fs.readFileSync(path.join(SK, 'references', 'run-control.md'), 'utf8'), /advisory/);
});
