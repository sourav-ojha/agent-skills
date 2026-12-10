// Phase 4 Task 2: per-stage token attribution for factory runs (si runs-factory). Transcripts are written into a temp dir.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, tmpDir } from './helpers.mjs';
import { parseSession } from '../../skills/skill-insights/core/scripts/lib/transcripts.mjs';
import { STAGES, classifyCommand, subagentRole, sessionStages, splitStages } from '../../skills/skill-insights/core/scripts/lib/stages.mjs';
import { briefGroup, attributeFeatures, percentile, stageSummary, route } from '../../skills/skill-insights/core/scripts/lib/factory.mjs';

const SI = path.join(REPO, 'skills/skill-insights/core/scripts/si.mjs');
const T = (min, sec = 0) => new Date(Date.UTC(2026, 11, 9, 10, min, sec)).toISOString();
const U = (i, o = 0, cc = 0, cr = 0) => ({ input_tokens: i, output_tokens: o, cache_creation_input_tokens: cc, cache_read_input_tokens: cr });
const asst = (id, min, use, content = [{ type: 'text', text: 'SECRET TEXT' }], model = 'claude-sonnet-5') => ({ type: 'assistant', timestamp: T(min), message: { id, model, usage: use, content } });
const tu = (name, input, id) => ({ type: 'tool_use', id, name, input });
const res = (min, id) => ({ type: 'user', timestamp: T(min, 30), message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'SECRET OUTPUT' }] } });
const jl = (a) => a.map((o) => JSON.stringify(o)).join('\n') + '\n';
const FILE = (n) => `/Users/alice/secretclone/src/${n}.js`;

// Two Read turns, an Edit, an `npm test` Bash turn, a final Edit. Tokens = in + out + cache_create; cache_read (9999) is beside.
// orient = 100 + 200, check = 800, build = 400 + 1600.
const builderLines = (p, b = 0) => [
  asst(`${p}1`, b + 1, U(100), [tu('Read', { file_path: FILE('a') }, `${p}t1`)]), res(b + 1, `${p}t1`),
  asst(`${p}2`, b + 2, U(150, 50, 0, 9999), [tu('Read', { file_path: FILE('b') }, `${p}t2`)]), res(b + 2, `${p}t2`),
  asst(`${p}3`, b + 3, U(300, 100), [tu('Edit', { file_path: FILE('a'), old_string: 'x', new_string: 'y' }, `${p}t3`)]), res(b + 3, `${p}t3`),
  asst(`${p}4`, b + 4, U(500, 100, 200), [tu('Bash', { command: 'npm test -- --grep SECRETCMD' }, `${p}t4`)]), res(b + 4, `${p}t4`),
  asst(`${p}5`, b + 5, U(1000, 600), [tu('Edit', { file_path: FILE('b'), old_string: 'x', new_string: 'y' }, `${p}t5`)]), res(b + 5, `${p}t5`),
];
// A subagent: reads an implementer role file (when given), runs vitest, edits. 10 + 20 + 40 tokens.
const subLines = (role, b, p = `s${role}`) => [
  asst(`${p}1`, b, U(10), [tu('Read', { file_path: role ? `/Users/alice/.claude/skills/implementer/core/roles/${role}.md` : FILE('c') }, `${p}t1`)]), res(b, `${p}t1`),
  asst(`${p}2`, b + 1, U(20), [tu('Bash', { command: 'npx vitest run SECRETCMD' }, `${p}t2`)]), res(b + 1, `${p}t2`),
  asst(`${p}3`, b + 2, U(40), [tu('Write', { file_path: FILE('c'), content: 'SECRET TEXT' }, `${p}t3`)]),
];
const entries = (lines) => parseSession(jl(lines)).entries;
const zero = () => Object.fromEntries(STAGES.map((s) => [s, 0]));
const st = (o) => ({ ...zero(), ...o });

test('S1 parseSession: Bash entries carry a check class (command text dropped), usage entries carry the model', () => {
  const e = entries(builderLines('m'));
  const bash = e.filter((x) => x.tool === 'Bash');
  assert.deepEqual(bash.map((x) => x.check), ['test']);
  assert.ok(e.filter((x) => x.usage).every((x) => x.model === 'claude-sonnet-5'));
  assert.ok(!JSON.stringify(e).includes('SECRETCMD') && !JSON.stringify(e).includes('npm test'), 'command text is never kept');
  const bad = parseSession(jl([asst('x', 1, U(1), [], '../etc/passwd')])).entries.find((x) => x.usage);
  assert.equal(bad.model, null, 'a model outside the MODEL pattern is dropped');
});

test('S2 classifyCommand: test, lint, typecheck, build or null, first match in that order', () => {
  const table = [['node --test x', 'test'], ['npx vitest', 'test'], ['npm run lint', 'lint'], ['npx tsc --noEmit', 'typecheck'], ['git status', null],
    ['pnpm test', 'test'], ['yarn run test', 'test'], ['pytest -q', 'test'], ['go test ./...', 'test'], ['cargo test', 'test'], ['node scripts/run-tests.mjs quick', 'test'],
    ['npm run typecheck', 'typecheck'], ['npx eslint .', 'lint'], ['npm run build', 'build'], ['ls', null], ['', null]];
  // Only a command position counts: start of a shell segment (after ; && || |), after env assignments or npx; quoted text never.
  table.push(['echo lint', null], ['git commit -m "fix lint"', null], ['npm install mocha', null], ['cat test.md', null], ['echo "npm test"', null],
    ['git log --grep=jest', null], ['grep -r typecheck src', null], ['cat lint-report.txt', null], ["git commit -m 'run tests; npm test'", null],
    ['cd app && npm test', 'test'], ['CI=1 npx vitest run', 'test'], ['FOO=bar npm run lint', 'lint'], ['npm ci; npm run build', 'build'],
    ['git status | grep x', null], ['python -m pytest', 'test'], ['ls || npx tsc -p .', 'typecheck'],
    // wrappers, subshells, loops, workspace flags and local bins (fix round 2)
    ['sudo npm test', 'test'], ['timeout 300 node --test x', 'test'], ['time npm test', 'test'], ['env CI=1 npm test', 'test'],
    ['for f in a b; do node --test $f; done', 'test'], ['cd app && (npm run test)', 'test'], ['pnpm --filter web typecheck', 'typecheck'],
    ['pnpm --filter web test', 'test'], ['pnpm --filter web exec vitest run', 'test'], ['pnpm -C app test', 'test'], ['npm --prefix app test', 'test'],
    ['npm -w pkg run lint', 'lint'], ['yarn workspace web tsc', 'typecheck'], ['npx -p typescript tsc', 'typecheck'], ['./node_modules/.bin/vitest run', 'test'],
    ['node_modules/.bin/tsc -p .', 'typecheck'], ['npm run test -- --watch=false', 'test'], ['FOO=1 npm test', 'test'], ['npm t', 'test'], ['npx playwright test', 'test'],
    ['if true; then npm run lint; fi', 'lint'], ['{ npm run build; }', 'build'], ['nice -n 5 npm test', 'test'], ['npm run test:unit', 'test'],
    ['grep -r "npm test"', null], ['pnpm install mocha', null], ['yarn add -D eslint', null], ['sudo cat test.md', null], ['env | grep lint', null]);
  for (const [cmd, want] of table) assert.equal(classifyCommand(cmd), want, cmd);
  assert.equal(classifyCommand(undefined), null);
});

test('S3 builder stages: orient before the first write, check for test turns, build for the rest; fix sessions keep the sub-split', () => {
  const e = entries(builderLines('b'));
  assert.deepEqual(sessionStages(e, { role: 'builder', group: 'build' }), st({ orient: 300, check: 800, build: 2000 }));
  assert.deepEqual(sessionStages(e, { role: 'builder', group: 'fix' }), st({ fix: 3100 }));
  assert.deepEqual(sessionStages(e, { role: 'builder', group: 'continue' }), st({ fix: 3100 }));
  assert.deepEqual(splitStages(e), st({ orient: 300, check: 800, build: 2000 }), 'the sub-split of a fix session equals a build session split');
  assert.deepEqual(sessionStages(e, { role: 'author' }), st({ author: 3100 }));
  assert.deepEqual(sessionStages(e, { role: 'evaluator' }), st({ evaluator: 3100 }));
});

test('S4 subagents take the stage of the implementer role file they read, else the parent heuristics', () => {
  const rev = entries(subLines('reviewer', 1)); const qa = entries(subLines('qa', 1)); const none = entries(subLines(null, 1));
  assert.equal(subagentRole(rev), 'reviewer'); assert.equal(subagentRole(qa), 'qa'); assert.equal(subagentRole(none), null);
  assert.deepEqual(sessionStages(rev, { role: 'builder', group: 'build', subagentRole: 'reviewer' }), st({ review: 70 }));
  assert.deepEqual(sessionStages(qa, { role: 'builder', group: 'build', subagentRole: 'qa' }), st({ test: 70 }));
  for (const r of ['security', 'database']) assert.deepEqual(sessionStages(rev, { role: 'builder', group: 'build', subagentRole: r }), st({ review: 70 }), r);
  for (const r of ['architect', 'software-engineer']) assert.deepEqual(sessionStages(rev, { role: 'builder', group: 'build', subagentRole: r }), st({ build: 70 }), r);
  assert.deepEqual(sessionStages(none, { role: 'builder', group: 'build', subagentRole: null }), st({ orient: 10, check: 20, build: 40 }), 'main thread');
  assert.deepEqual(sessionStages(none, { role: 'builder', group: 'build', subagentRole: null, subagent: true }), st({ check: 20, build: 50 }), 'orient is main-thread only');
  assert.deepEqual(sessionStages(rev, { role: 'builder', group: 'fix', subagentRole: 'reviewer' }), st({ fix: 70 }));
});

test('S5 briefGroup: continue when continue is true, else build, else fix; unknown is null', () => {
  assert.equal(briefGroup({ brief: 'build' }), 'build');
  for (const b of ['local_fix', 'antigaming_fix', 'ci_fix', 'symptom_fix']) assert.equal(briefGroup({ brief: b }), 'fix');
  assert.equal(briefGroup({ brief: 'build', continue: true }), 'continue');
  assert.equal(briefGroup({ brief: 'ci_fix', continue: false }), 'fix');
  assert.equal(briefGroup({}), null); assert.equal(briefGroup({ brief: 'rm -rf' }), null); assert.equal(briefGroup(null), null);
});

test('S6 percentile is nearest rank; empty is null', () => {
  const xs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(percentile(xs, 0.9), 9);
  assert.equal(percentile([...xs].reverse(), 0.5), 5);
  assert.equal(percentile([7], 0.9), 7);
  assert.equal(percentile([1, 2, 3, 4, 5, 6], 0.9), 6, 'nearest rank (ceil), not rounding');
  assert.equal(percentile([], 0.5), null);
});

const S = (role, id, n, extra = {}) => ({ role, id, in: n, out: 0, cache_create: 0, cache_read: 0, turns: 1, ...extra });
const R = (feature, run, a, b, sessions, extra = {}) => ({ kind: 'factory-run', run, feature, project: 'aaaaaa', outcome: 'merged', verdict: 'pass', criteria_count: 3, ts_start: T(a), ts_end: T(b), sessions, ...extra });
const wt = (id, folder, min, tokens) => ({ id, folder, ts: Date.parse(T(min)), tokens, cache_read: 0 });

test('S7 rule_met needs at least 10 features and overall coverage at least 90%', () => {
  const row = (linked, unlinked) => ({ run: 'r', feature: 'FEATURE-1', stages: st({ build: linked }), by_role_group: { 'builder/build': [linked] }, linked_tokens: linked, unlinked_tokens: unlinked, missing_tokens: 0, missing_ids: 0, coverage: linked / (linked + unlinked) });
  const nine = stageSummary(Array.from({ length: 9 }, () => row(95, 5)));
  assert.equal(nine.coverage.features, 9); assert.equal(nine.coverage.at_least_90, 9); assert.equal(nine.coverage.rule_met, false);
  const ten = stageSummary(Array.from({ length: 10 }, () => row(9, 1)));
  assert.equal(ten.coverage.overall, 0.9); assert.equal(ten.coverage.rule_met, true);
  const s = stageSummary([row(10, 0), row(30, 0), row(20, 0)]);
  assert.deepEqual(s.role_group, [{ key: 'builder/build', n: 3, median: 20, p90: 30 }]);
  assert.deepEqual(s.stage.find((x) => x.stage === 'build'), { stage: 'build', n: 3, median: 20, p90: 30 });
  assert.deepEqual(stageSummary([]).coverage, { features: 0, at_least_90: 0, overall: null, rule_met: false });
});

test('S8 attributeFeatures: linked by id, unlinked in the window and folder, missing ids lower coverage', () => {
  const a = { entries: entries(builderLines('a')), subagents: [{ entries: entries(subLines('reviewer', 1)) }], folder: 'F1' };
  const byId = new Map([['a', a]]);
  const rec = R('FEATURE-1', 'r1', 0, 30, [S('builder', 'a', 1, { brief: 'build' }), S('builder', 'm', 900, { brief: 'ci_fix' }), S('evaluator', null, 5)]);
  const turns = [wt('c', 'F1', 6, 600), wt('c', 'F1', 45, 7777), wt('x', 'F9', 6, 8888), wt('a', 'F1', 6, 9999)];
  const [row] = attributeFeatures([rec], byId, turns);
  assert.deepEqual(row.stages, st({ orient: 300, check: 800, build: 2000, review: 70 }));
  assert.equal(row.linked_tokens, 3170); assert.equal(row.cache_read, 9999);
  assert.equal(row.unlinked_tokens, 600, 'only the unrecorded turn in the window and the same folder');
  assert.equal(row.missing_ids, 2, 'the id without a transcript and the session without an id');
  assert.equal(row.missing_tokens, 905);
  assert.equal(row.tokens, 3170 + 905);
  assert.equal(row.coverage, 3170 / (3170 + 600 + 905));
  assert.deepEqual(row.by_role_group, { 'builder/build': [3170], 'builder/fix': [900], evaluator: [5] });
  assert.deepEqual([row.run, row.feature, row.criteria_count, row.verdict, row.outcome], ['r1', 'FEATURE-1', 3, 'pass', 'merged']);
  const none = attributeFeatures([R('FEATURE-2', 'r1', 0, 1, [])], byId, turns)[0];
  assert.equal(none.coverage, null, 'nothing recorded, nothing to attribute');
});

test('S9 Review Focus 2: same id in two records counts once in the later one; coverage never above 1', () => {
  const byId = new Map([['a', { entries: entries(builderLines('a')), subagents: [], folder: 'F1' }]]);
  const early = R('FEATURE-1', 'r1', 0, 10, [S('builder', 'a', 1, { brief: 'build' })]);
  const late = R('FEATURE-1', 'r2', 20, 30, [S('builder', 'a', 1, { brief: 'symptom_fix' })]);
  const rows = attributeFeatures([late, early], byId, []);
  const r1 = rows.find((r) => r.run === 'r1'); const r2 = rows.find((r) => r.run === 'r2');
  assert.equal(r2.linked_tokens, 3100); assert.equal(r1.linked_tokens, 0);
  assert.equal(r1.shared_ids, 1); assert.equal(r2.shared_ids, 1);
  assert.equal(r2.stages.fix, 3100); assert.deepEqual(r2.fix_split, st({ orient: 300, check: 800, build: 2000 }));
  assert.equal(r1.coverage, null); assert.equal(r1.missing_ids, 0, 'a shared id is not missing');
  // an unlinked turn inside two windows of the same folder counts in one feature only
  const two = attributeFeatures([R('FEATURE-1', 'r1', 0, 10, [S('builder', 'a', 1)]), R('FEATURE-2', 'r1', 5, 15, [S('builder', 'b', 1)])],
    new Map([['a', { entries: entries(builderLines('a')), subagents: [], folder: 'F1' }], ['b', { entries: entries(builderLines('b', 20)), subagents: [], folder: 'F1' }]]), [wt('c', 'F1', 7, 100)]);
  assert.equal(two.reduce((t, r) => t + r.unlinked_tokens, 0), 100);
  for (const r of [...rows, ...two]) assert.ok(r.coverage === null || (r.coverage >= 0 && r.coverage <= 1));
  const s = stageSummary([...rows, ...two]);
  assert.ok(s.coverage.overall <= 1);
});

// ---- end to end through the CLI (--repo mode) ----
function fixture() {
  const root = tmpDir('si-stages-');
  const projects = path.join(root, 'projects');
  const one = path.join(projects, '-Users-alice-secretclone-one'); const two = path.join(projects, '-Users-alice-secretclone-two'); const other = path.join(projects, '-Users-alice-other');
  for (const d of [path.join(one, 'a', 'subagents'), path.join(one, 'zz', 'subagents'), two, other]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(one, 'a.jsonl'), jl(builderLines('a', 0)));
  fs.writeFileSync(path.join(one, 'a', 'subagents', 'agent-r.jsonl'), jl(subLines('reviewer', 2)));
  fs.writeFileSync(path.join(one, 'a', 'subagents', 'agent-r.meta.json'), '{}');
  fs.writeFileSync(path.join(one, 'c.jsonl'), jl([asst('c1', 6, U(900))])); // unrecorded, inside FEATURE-1's window
  fs.writeFileSync(path.join(one, 'zz', 'subagents', 'agent-z.jsonl'), jl([asst('z1', 7, U(50))])); // parent id zz is in no record
  fs.writeFileSync(path.join(one, 'd.jsonl'), jl([asst('d1', 41, U(70), [tu('Edit', { file_path: FILE('d'), old_string: 'x', new_string: 'y' }, 'dt1')])]));
  fs.writeFileSync(path.join(one, 'au1.jsonl'), jl([asst('u1', 25, U(400))]));
  const b = builderLines('b', 10);
  fs.writeFileSync(path.join(two, 'b.jsonl'), jl(b));
  fs.writeFileSync(path.join(two, 'b2.jsonl'), jl([...b, asst('b6', 20, U(500), [tu('Edit', { file_path: FILE('e'), old_string: 'x', new_string: 'y' }, 'bt6')])])); // fork repeats b
  fs.writeFileSync(path.join(other, 'x.jsonl'), jl([asst('x1', 6, U(123456))])); // no recorded id in this folder
  const fh = path.join(root, 'fh'); fs.mkdirSync(path.join(fh, 'records', 'o__r'), { recursive: true });
  const recs = [
    R('FEATURE-1', 'r1', 0, 30, [S('builder', 'a', 1, { brief: 'build' }), S('builder', 'b', 1, { brief: 'ci_fix' }), S('builder', 'b2', 1, { brief: 'ci_fix', continue: true }), S('builder', 'm', 900, { brief: 'build' })], { project: 'p1' }),
    R('FEATURE-2', 'r2', 40, 50, [S('builder', 'a', 1, { brief: 'build' }), S('builder', 'd', 1, { brief: 'build' })], { project: 'p1' }),
  ];
  fs.writeFileSync(path.join(fh, 'records', 'o__r.jsonl'), jl(recs));
  fs.writeFileSync(path.join(fh, 'records', 'o__r', 'author-usage.jsonl'), jl([{ at: T(25), feature: 'FEATURE-1', id: 'au1', in: 400, out: 0, cache_create: 0, cache_read: 0, turns: 1 }]));
  return { root, projects, fh };
}
const run = (f, ...a) => { const r = spawnSync('node', [SI, 'runs-factory', '--projects-dir', f.projects, '--repo', 'o/r', ...a], { encoding: 'utf8', env: { ...process.env, FACTORY_HOME: f.fh } }); return { code: r.status, out: r.stdout, err: r.stderr }; };
const leaks = (f, text) => ['secretclone', 'alice', f.root, 'SECRETCMD', 'npm test', 'vitest', 'SECRET TEXT', 'SECRET OUTPUT', '.jsonl', 'subagents'].filter((s) => text.includes(s));

test('S10 CLI --json: join by id across folders, fork counted once, unknown subagent parent unlinked, missing ids, shared id, author sessions', () => {
  const f = fixture();
  const r = run(f, '--json');
  assert.equal(r.code, 0, r.err);
  const { rows, summary } = JSON.parse(r.out);
  const f1 = rows.find((x) => x.feature === 'FEATURE-1'); const f2 = rows.find((x) => x.feature === 'FEATURE-2');
  // FEATURE-1: a moved to the later record; b and its fork b2 (own turn only) are fix; m is missing; au1 is the author.
  assert.deepEqual(f1.stages, st({ fix: 3600, author: 400 }));
  assert.deepEqual(f1.fix_split, st({ orient: 300, check: 800, build: 2500 }));
  assert.equal(f1.linked_tokens, 4000);
  assert.equal(f1.unlinked_tokens, 950, 'c (900) and the subagent of unrecorded zz (50); the other folder is not counted');
  assert.equal(f1.missing_ids, 1); assert.equal(f1.missing_tokens, 900);
  assert.equal(f1.shared_ids, 1);
  assert.equal(f1.coverage, 4000 / 5850);
  assert.equal(f1.cache_read, 9999, 'the fork repeats cache_read too; counted once');
  // FEATURE-2: a with its reviewer subagent, and d.
  assert.deepEqual(f2.stages, st({ orient: 300, check: 800, build: 2070, review: 70 }));
  assert.equal(f2.coverage, 1); assert.equal(f2.shared_ids, 1);
  assert.deepEqual(summary.coverage, { features: 2, at_least_90: 1, overall: 7240 / 9090, rule_met: false });
  assert.deepEqual(summary.role_group.find((x) => x.key === 'builder/continue'), { key: 'builder/continue', n: 1, median: 500, p90: 500 });
  assert.deepEqual(summary.role_group.find((x) => x.key === 'author'), { key: 'author', n: 1, median: 400, p90: 400 });
  assert.deepEqual(leaks(f, r.out), []);
});

test('S11 CLI text: existing table, then the two stage tables and the attribution rule line; metadata only', () => {
  const f = fixture();
  const r = run(f);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^feature \| tier \| outcome/m);
  assert.match(r.out, /tokens by role and brief kind \(median, p90\)/);
  assert.match(r.out, /^builder\/fix \| 1 \| 3\.1k \| 3\.1k$/m);
  assert.match(r.out, /tokens by stage/);
  assert.match(r.out, /^review \| 2 \| /m);
  assert.match(r.out, /attribution: 80% of 9\.1k tokens over 2 features; rule \(>=90% on >=10 features\): not met/);
  assert.ok(r.out.indexOf('tokens by stage') > r.out.indexOf('feature | tier'));
  assert.deepEqual(leaks(f, r.out + r.err), []);
  const out = path.join(f.root, 'stages.json');
  const w = run(f, '--json', '--out', out);
  assert.equal(w.code, 0, w.err);
  const written = fs.readFileSync(out, 'utf8');
  assert.equal(JSON.parse(written).rows.length, 2);
  assert.deepEqual(leaks(f, written), []);
});

// ---- fix round 1 ----
const msgLine = (id, min, use, content) => ({ type: 'assistant', timestamp: T(min), message: { id, model: 'claude-sonnet-5', usage: use, content } });

test('S12 I3 a message split over several lines keeps every tool block and its usage once', () => {
  const e = entries([
    msgLine('x1', 1, U(100), [tu('Bash', { command: 'npm test' }, 't1')]), msgLine('x1', 1, U(100), [tu('Read', { file_path: FILE('a') }, 't2')]),
    msgLine('x2', 2, U(200), [tu('Edit', { file_path: FILE('a'), old_string: 'a', new_string: 'b' }, 't3')]), msgLine('x2', 2, U(200), [{ type: 'text', text: 'SECRET TEXT' }]),
    msgLine('x3', 3, U(400), [tu('Read', { file_path: FILE('b') }, 't4')]),
  ]);
  assert.deepEqual(e.filter((x) => x.tool).map((x) => x.tool), ['Bash', 'Read', 'Edit', 'Read']);
  assert.equal(e.filter((x) => x.usage).length, 3, 'usage once per message');
  assert.deepEqual(splitStages(e), st({ check: 100, build: 600 }), 'the Bash on a non-last line still makes the turn check; the Edit sets the first write');
  // a streamed repeat of the same block (same tool id) is still one entry
  const r = entries([msgLine('y', 1, U(5), [tu('Read', { file_path: FILE('a') }, 'r1')]), msgLine('y', 1, U(5), [tu('Read', { file_path: FILE('a') }, 'r1')])]);
  assert.equal(r.filter((x) => x.tool).length, 1);
});

test('S13 M3 negative, NaN or huge recorded tokens are clamped: coverage stays within [0, 1]', () => {
  const byId = new Map([['a', { entries: entries(builderLines('a')), subagents: [], folder: 'F1' }]]);
  const [row] = attributeFeatures([R('FEATURE-1', 'r1', 0, 30, [S('builder', 'a', 1), S('builder', 'm', -90, { out: Number.NaN }), S('author', 'n', 0, { tokens: -5 })])], byId, []);
  assert.equal(row.missing_tokens, 0); assert.equal(row.coverage, 1);
  const [big] = attributeFeatures([R('FEATURE-1', 'r1', 0, 30, [S('builder', 'a', 1), S('builder', 'm', 1e308, { out: 1e308 })])], byId, []);
  assert.ok(Number.isSafeInteger(big.missing_tokens) && big.coverage > 0 && big.coverage <= 1);
  const [fb] = attributeFeatures([R('FEATURE-1', 'r1', 0, 30, [S('builder', 'm', 500, { tokens: null }), S('author', 'n', 0, { tokens: 'x', out: 7 })])], byId, []);
  assert.equal(fb.missing_tokens, 507, 'a non-numeric tokens field falls back to in + out + cache_create');
});

test('S14 I5 rows carry the records project hash and skill stamps, validated; an unknown-role subagent is check or build', () => {
  const skills = { 'delivery-orchestrator': { version: '1.2.0', sha: '0123456789ab' }, implementer: { version: '../x', sha: 'abcdefabcdef' }, 'bad/../x': { version: '1', sha: '0123456789ab' }, other: { version: '1', sha: '/Users/alice' } };
  const byId = new Map([['a', { entries: entries(builderLines('a')), subagents: [{ entries: entries(subLines(null, 1)) }], folder: 'F1' }]]);
  const [row] = attributeFeatures([R('FEATURE-1', 'r1', 0, 30, [S('builder', 'a', 1, { brief: 'build' })], { project: 'abc123', skills })], byId, []);
  assert.equal(row.project, 'abc123');
  assert.deepEqual(row.skills, { 'delivery-orchestrator': { version: '1.2.0', sha: '0123456789ab' }, implementer: { version: null, sha: 'abcdefabcdef' } });
  assert.deepEqual(row.stages, st({ orient: 300, check: 820, build: 2050 }));
  const [bad] = attributeFeatures([R('FEATURE-1', 'r1', 0, 30, [], { project: '/Users/alice/x', skills: 'x' })], byId, []);
  assert.equal(bad.project, null); assert.deepEqual(bad.skills, {});
});

test('S15 I1 I2 symlinked or unreadable transcripts never count: they are missing, coverage only drops', () => {
  const f = fixture();
  const baseRows = JSON.parse(run(f, '--json').out).rows;
  const base = baseRows.find((x) => x.feature === 'FEATURE-1'); const base2 = baseRows.find((x) => x.feature === 'FEATURE-2');
  const outside = path.join(f.root, 'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'agent-x.jsonl'), jl([asst('o1', 8, U(123456))]));
  fs.writeFileSync(path.join(outside, 'lnk.jsonl'), jl([asst('o2', 9, U(234567))]));
  const one = path.join(f.projects, '-Users-alice-secretclone-one');
  fs.mkdirSync(path.join(one, 'gone')); fs.symlinkSync(outside, path.join(one, 'gone', 'subagents')); // symlinked subagents dir
  fs.symlinkSync(path.join(outside, 'lnk.jsonl'), path.join(one, 'lnk.jsonl')); // symlinked main transcript
  fs.writeFileSync(path.join(one, 'empty.jsonl'), '');
  fs.writeFileSync(path.join(one, 'garbage.jsonl'), 'not json {{{\n\u0000\u0001\u0002\n');
  fs.mkdirSync(path.join(one, 'subonly', 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(one, 'subonly', 'subagents', 'agent-s.jsonl'), jl([asst('so1', 9, U(5))]));
  // I-B: links under ids that ARE found (FEATURE-2's a and d): a symlinked agent file in a real subagents folder, a symlinked subagents folder.
  fs.symlinkSync(path.join(outside, 'agent-x.jsonl'), path.join(one, 'a', 'subagents', 'agent-evil.jsonl'));
  fs.mkdirSync(path.join(one, 'd')); fs.symlinkSync(outside, path.join(one, 'd', 'subagents'));
  // I-C: usage lines that count no tokens, and a transcript cut after its first turn (6 of 900 recorded tokens).
  fs.writeFileSync(path.join(one, 'zero.jsonl'), jl([asst('zz1', 9, U(0, 0, 0, 0))]));
  fs.writeFileSync(path.join(one, 'nousage.jsonl'), jl([{ type: 'assistant', timestamp: T(9), message: { id: 'nu1', usage: {}, content: [] } }]));
  fs.writeFileSync(path.join(one, 'cronly.jsonl'), jl([asst('cr1', 9, U(0, 0, 0, 5000))]));
  fs.writeFileSync(path.join(one, 'trunc.jsonl'), jl([asst('tr1', 9, U(6))]) + '{"type":"assistant","timestamp":"2026-12-09T10:1');
  const recFile = path.join(f.fh, 'records', 'o__r.jsonl');
  const recs = fs.readFileSync(recFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  for (const id of ['gone', 'lnk', 'empty', 'garbage', 'subonly', 'zero', 'nousage', 'cronly', 'trunc']) recs[0].sessions.push(S('builder', id, 900, { brief: 'build' }));
  fs.writeFileSync(recFile, jl(recs));
  const r = run(f, '--json');
  assert.equal(r.code, 0, r.err);
  const rows = JSON.parse(r.out).rows;
  const row = rows.find((x) => x.feature === 'FEATURE-1'); const row2 = rows.find((x) => x.feature === 'FEATURE-2');
  assert.equal(row.linked_tokens, base.linked_tokens + 6, 'nothing linked from a symlink, an empty, garbage, zero-token or subagent-only transcript; trunc links its 6');
  assert.equal(row.unlinked_tokens, base.unlinked_tokens);
  assert.equal(row.missing_ids, base.missing_ids + 8);
  assert.equal(row.short_ids, 1, 'the truncated transcript is short of its recorded tokens');
  assert.equal(row.missing_tokens, base.missing_tokens + 8 * 900 + 894, 'the shortfall of the truncated transcript counts as missing');
  assert.ok(row.coverage < base.coverage);
  assert.equal(row2.linked_tokens, base2.linked_tokens, 'no symlinked subagent file or folder under a found id is read');
  assert.deepEqual(row2.stages, base2.stages);
  assert.doesNotMatch(r.out, /123456|234567/, 'tokens from outside the projects dir never appear');
});

test('S16 I4 --json is complete when piped (more than 64 KiB)', () => {
  const f = fixture();
  const recFile = path.join(f.fh, 'records', 'o__r.jsonl');
  const many = Array.from({ length: 300 }, (_, i) => R(`FEATURE-${i + 10}`, 'r9', 60, 70, [S('builder', `missing-${i}`, 10, { brief: 'build' })], { project: 'abc123' }));
  fs.appendFileSync(recFile, jl(many));
  const r = run(f, '--json');
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.length > 65536, `output is ${r.out.length} bytes`);
  assert.equal(JSON.parse(r.out).rows.length, 302);
});

// ---- Phase 4 Task 9: route string and tokens by (stage, model) ----
test('S17 route: most frequent model per role, ties to the lexicographically smallest, anything unvalidated is default', () => {
  const M = (role, model) => S(role, null, 1, model === undefined ? {} : { model });
  assert.equal(route({ sessions: [] }), 'builder=default;author=default;evaluator=default');
  assert.equal(route({ sessions: [M('builder', 'claude-opus-5'), M('builder', 'claude-sonnet-5'), M('builder', 'claude-sonnet-5'), M('author', 'claude-haiku-5'), M('evaluator', 'claude-opus-5')] }),
    'builder=claude-sonnet-5;author=claude-haiku-5;evaluator=claude-opus-5');
  assert.equal(route({ sessions: [M('builder', 'b-model'), M('builder', 'a-model')] }), 'builder=a-model;author=default;evaluator=default', 'a tie takes the smallest');
  assert.equal(route({ sessions: [M('builder', '../etc/passwd'), M('author', 'x;builder=evil'), M('evaluator', 7), M('builder', null), M('builder')] }), 'builder=default;author=default;evaluator=default');
  assert.equal(route({ sessions: [M('builder', '../x'), M('builder', 'claude-opus-5')] }), 'builder=claude-opus-5;author=default;evaluator=default', 'an invalid model does not count');
  assert.equal(route({ sessions: [M('reviewer', 'claude-opus-5'), null, 'x', 5] }), 'builder=default;author=default;evaluator=default');
  assert.equal(route(null), 'builder=default;author=default;evaluator=default'); assert.equal(route({ sessions: 'x' }), 'builder=default;author=default;evaluator=default');
  const [row] = attributeFeatures([R('FEATURE-1', 'r1', 0, 30, [M('builder', 'claude-opus-5'), M('evaluator', 'claude-haiku-5')])], new Map(), []);
  assert.equal(row.route, 'builder=claude-opus-5;author=default;evaluator=claude-haiku-5');
});

test('S18 stage_models: tokens by stage and model per turn; no model or an invalid one is unknown; counts only', () => {
  const lines = [
    asst('q1', 1, U(100), [tu('Read', { file_path: FILE('a') }, 'qt1')], 'claude-opus-5'), res(1, 'qt1'),
    asst('q2', 2, U(300), [tu('Edit', { file_path: FILE('a'), old_string: 'x', new_string: 'y' }, 'qt2')], '../etc/passwd'), res(2, 'qt2'),
    asst('q3', 3, U(500), [tu('Bash', { command: 'npm test' }, 'qt3')], 'claude-sonnet-5'), res(3, 'qt3'),
    asst('q4', 4, U(1000), [tu('Edit', { file_path: FILE('b'), old_string: 'x', new_string: 'y' }, 'qt4')], 'claude-sonnet-5'),
  ];
  const byId = new Map([['a', { entries: entries(lines), subagents: [{ entries: entries(subLines('reviewer', 1)) }], folder: 'F1' }], ['e', { entries: entries([asst('e1', 5, U(40), [], 'claude-haiku-5')]), subagents: [], folder: 'F1' }]]);
  const [row] = attributeFeatures([R('FEATURE-1', 'r1', 0, 30, [S('builder', 'a', 1, { brief: 'build' }), S('evaluator', 'e', 1)])], byId, []);
  assert.deepEqual(row.stage_models, { orient: { 'claude-opus-5': 100 }, build: { unknown: 300, 'claude-sonnet-5': 1000 }, check: { 'claude-sonnet-5': 500 }, review: { 'claude-sonnet-5': 70 }, evaluator: { 'claude-haiku-5': 40 } });
  const stageSum = (k) => Object.values(row.stage_models[k] || {}).reduce((t, x) => t + x, 0);
  for (const k of STAGES) assert.equal(stageSum(k), row.stages[k], k);
  assert.ok(!JSON.stringify(row).includes('passwd'));
});

test('S19 CLI: --json rows carry route and stage_models; text prints tokens by stage and model; metadata only', () => {
  const f = fixture();
  const recFile = path.join(f.fh, 'records', 'o__r.jsonl');
  const recs = fs.readFileSync(recFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  recs[0].sessions[0].model = 'claude-opus-5'; recs[0].sessions[1].model = 'not a model;';
  fs.writeFileSync(recFile, jl(recs));
  const r = run(f, '--json');
  assert.equal(r.code, 0, r.err);
  const rows = JSON.parse(r.out).rows;
  assert.equal(rows.find((x) => x.feature === 'FEATURE-1').route, 'builder=claude-opus-5;author=default;evaluator=default');
  assert.equal(rows.find((x) => x.feature === 'FEATURE-2').route, 'builder=default;author=default;evaluator=default');
  assert.equal(rows.find((x) => x.feature === 'FEATURE-2').stage_models.build['claude-sonnet-5'], 2070);
  const t = run(f);
  assert.match(t.out, /tokens by stage and model/);
  assert.match(t.out, /^build \| claude-sonnet-5 \| \d/m);
  assert.deepEqual(leaks(f, t.out + r.out), []);
});

// ---- Phase 4 Task 9 fix round 1: the configured route, and --route / --skills filters ----
const DEF = 'builder=default;author=default;evaluator=default';
test('S20 route comes from the record models field; sessions only matter for an old record without the field', () => {
  const M = (role, model) => S(role, null, 1, { model });
  const cfg = { builder: 'claude-opus-5', author: 'claude-haiku-5' };
  // an api-only feature (no evaluator session) and a ui feature (evaluator session with the CLI's own model) under one config: ONE route
  const api = route({ models: cfg, sessions: [M('builder', 'claude-opus-5')] });
  const ui = route({ models: cfg, sessions: [M('builder', 'claude-opus-5'), M('evaluator', 'claude-sonnet-5')] });
  assert.equal(api, 'builder=claude-opus-5;author=claude-haiku-5;evaluator=default'); assert.equal(ui, api);
  // fallback_model switched mid-run: later sessions ran on another model, the configured route is unchanged
  assert.equal(route({ models: cfg, sessions: [M('builder', 'claude-opus-5'), M('builder', 'claude-fallback'), M('builder', 'claude-fallback')] }), api);
  // an author-only config change is a different route
  assert.notEqual(route({ models: { ...cfg, author: 'claude-sonnet-5' }, sessions: [] }), api);
  // an empty field is a record that knows no model was configured: default, not the sessions' models
  assert.equal(route({ models: {}, sessions: [M('builder', 'claude-opus-5')] }), DEF);
  // hostile values in the record => default per role
  assert.equal(route({ models: { builder: '../etc/passwd', author: 'x;builder=evil', evaluator: 7 }, sessions: [] }), DEF);
  assert.equal(route({ models: { builder: ['a'], author: { x: 1 }, evaluator: 'a b' } }), DEF);
  for (const bad of ['x', null, [], 5]) assert.equal(route({ models: bad, sessions: [M('builder', 'claude-opus-5')] }), 'builder=claude-opus-5;author=default;evaluator=default', 'a malformed field is a record without it');
  assert.equal(route({ models: Object.create({ builder: 'claude-opus-5' }) }), DEF, 'inherited keys are not read');
  // old record: previous behaviour
  assert.equal(route({ sessions: [M('builder', 'claude-opus-5')] }), 'builder=claude-opus-5;author=default;evaluator=default');
});

// A records file as the driver writes it: 12 features under skill stamp A (baseline) and the same 12 under stamp B (candidate),
// api-only and ui features mixed (the cost-set shape), configured models differ per group.
function filterFixture() {
  const root = tmpDir('si-filter-');
  const projects = path.join(root, 'projects'); fs.mkdirSync(projects);
  const fh = path.join(root, 'fh'); fs.mkdirSync(path.join(fh, 'records'), { recursive: true });
  const stamp = (sha) => ({ 'delivery-orchestrator': { version: '1.0.0', sha } });
  const recs = [];
  const mk = (group, sha, models, tokens, fails) => Array.from({ length: 12 }, (_, i) => {
    const ui = i >= 4;
    const sessions = [S('builder', `m-${group}-${i}`, tokens, { brief: 'build', model: 'claude-fallback-x' }), ...(ui ? [S('evaluator', `e-${group}-${i}`, 50, { model: 'claude-eval' })] : [])];
    return R(`FEATURE-${String(i + 1).padStart(3, '0')}`, group, i * 2, i * 2 + 1, sessions, { project: 'abc123', skills: stamp(sha), models, verdict: i < fails ? 'fail' : 'pass' });
  });
  recs.push(...mk('base', '0123456789ab', {}, 1000, 0), ...mk('cand', 'ba9876543210', { builder: 'claude-sonnet-5' }, 700, 0));
  fs.writeFileSync(path.join(fh, 'records', 'o__r.jsonl'), jl(recs));
  return { root, projects, fh };
}
const COST = path.join(REPO, 'bench', 'factory', 'cost.mjs');
const si = (f, ...a) => run(f, '--json', ...a);

test('S21 --skills cuts one stamp out of a records file; a candidate file no longer holds baseline rows', () => {
  const f = filterFixture();
  const all = JSON.parse(si(f).out).rows; assert.equal(all.length, 24);
  const base = si(f, '--skills', '0123456'); assert.equal(base.code, 0, base.err);
  const rb = JSON.parse(base.out).rows; assert.equal(rb.length, 12);
  assert.ok(rb.every((x) => x.skills['delivery-orchestrator'].sha === '0123456789ab' && x.run === 'base'));
  assert.equal(JSON.parse(si(f, '--skills', '0123456789AB').out).rows.length, 12, 'case-insensitive, full 12 hex');
  assert.equal(JSON.parse(si(f, '--skills', 'deadbee').out).rows.length, 0);
  const text = run(f, '--skills', 'ba98765'); assert.equal(text.code, 0, text.err);
  assert.deepEqual(text.out.split('\n').filter((l) => l.startsWith('attribution run ')).map((l) => l.split(' ')[2].replace(':', '')), ['cand'], 'the run lines and tables hold the kept run only');
  assert.match(text.out, /attribution: .* over 12 features/);
  for (const bad of ['abc', 'xyz1234', '0123456789abcdef0123456789abcdef012345678', '../x', '', '0123456;x', '0123456789abc', 'deadbeefdeadbeef']) {
    const r = si(f, '--skills', bad); assert.equal(r.code, 2, bad); assert.equal(r.err.trim().split('\n').length, 1, bad); assert.match(r.err, /--skills/);
  }
  assert.equal(si(f, '--skills').code, 2, 'a missing value');
});

test('S22 --route selects the records of one configured route', () => {
  const f = filterFixture();
  const rows = JSON.parse(si(f).out).rows;
  const routes = [...new Set(rows.map((x) => x.route))].sort();
  assert.deepEqual(routes, ['builder=claude-sonnet-5;author=default;evaluator=default', DEF].sort(), 'api and ui rows of one config share one route; the fallback and evaluator session models do not leak in');
  const cand = JSON.parse(si(f, '--route', 'builder=claude-sonnet-5;author=default;evaluator=default').out).rows;
  assert.equal(cand.length, 12); assert.ok(cand.every((x) => x.run === 'cand'));
  assert.equal(JSON.parse(si(f, '--route', DEF).out).rows.length, 12);
  assert.equal(JSON.parse(si(f, '--route', 'builder=nothing;author=default;evaluator=default').out).rows.length, 0);
  for (const bad of ['', 'builder=x', 'builder=../x;author=default;evaluator=default', 'x;y;z', 'builder=default;author=default;evaluator=default;extra=1']) assert.equal(si(f, '--route', bad).code, 2, bad);
  assert.equal(si(f, '--route').code, 2);
  const both = JSON.parse(si(f, '--route', DEF, '--skills', 'ba98765').out).rows; assert.equal(both.length, 0, 'filters combine with and');
});

test('S23 end to end from ONE records file: compare on --skills cuts, routes on --route cuts', () => {
  const f = filterFixture();
  const out = (name, ...a) => { const r = si(f, ...a); assert.equal(r.code, 0, r.err); const p = path.join(f.root, name); fs.writeFileSync(p, r.out); return p; };
  const b = out('b.json', '--skills', '0123456'); const c = out('c.json', '--skills', 'ba98765');
  const cmp = spawnSync(process.execPath, [COST, 'compare', '--baseline', b, '--candidate', c, '--json'], { encoding: 'utf8' });
  assert.ok(cmp.status === 0 || cmp.status === 3, cmp.stderr); assert.equal(JSON.parse(cmp.stdout).paired, 12);
  const whole = out('whole.json');
  assert.equal(spawnSync(process.execPath, [COST, 'compare', '--baseline', whole, '--candidate', whole, '--json'], { encoding: 'utf8' }).status, 2, 'the unfiltered file is refused');
  // routes need one stamp: cut by route instead of by stamp, then give both files one stamp
  const ra = out('ra.json', '--route', DEF); const rc = out('rc.json', '--route', 'builder=claude-sonnet-5;author=default;evaluator=default');
  const same = (p) => { const d = JSON.parse(fs.readFileSync(p, 'utf8')); for (const x of d.rows) x.skills['delivery-orchestrator'].sha = '0123456789ab'; fs.writeFileSync(p, JSON.stringify(d)); };
  same(ra); same(rc);
  const rt = spawnSync(process.execPath, [COST, 'routes', '--in', ra, '--in', rc, '--json'], { encoding: 'utf8' });
  assert.ok(rt.status === 0 || rt.status === 3, rt.stderr);
  const j = JSON.parse(rt.stdout); assert.equal(j.shared, 12); assert.equal(j.routes.length, 2);
});

test('S24 the stage and model table says what it pools; with --route it is that route only', () => {
  const f = filterFixture();
  const all = run(f); assert.match(all.out, /tokens by stage and model \(all runs in the records file/);
  const one = run(f, '--route', DEF); assert.match(one.out, /tokens by stage and model \(route builder=default;author=default;evaluator=default only;/);
});

// Two routes at the candidate stamp (an author-only difference, and an evaluator model that extends another's name) beside the baseline.
function routeFixture() {
  const root = tmpDir('si-route-');
  const projects = path.join(root, 'projects'); fs.mkdirSync(projects);
  const fh = path.join(root, 'fh'); fs.mkdirSync(path.join(fh, 'records'), { recursive: true });
  const stamp = (sha) => ({ 'delivery-orchestrator': { version: '1.0.0', sha } });
  const mk = (group, sha, models, tokens) => Array.from({ length: 12 }, (_, i) => R(`FEATURE-${String(i + 1).padStart(3, '0')}`, group, i * 2, i * 2 + 1, [S('builder', `m-${group}-${i}`, tokens, { brief: 'build' })], { project: 'abc123', skills: stamp(sha), models }));
  fs.writeFileSync(path.join(fh, 'records', 'o__r.jsonl'), jl([
    ...mk('base', '0123456789ab', {}, 1000),
    ...mk('r1', 'ba9876543210', { builder: 'claude-sonnet-5' }, 700),
    ...mk('r2', 'ba9876543210', { builder: 'claude-sonnet-5', author: 'claude-haiku-5', evaluator: 'claude-opus-5-long' }, 550)]));
  return { root, projects, fh };
}
const R1 = 'builder=claude-sonnet-5;author=default;evaluator=default';
const R2 = 'builder=claude-sonnet-5;author=claude-haiku-5;evaluator=claude-opus-5-long';
const costOf = (f, name, ...a) => { const r = si(f, ...a); assert.equal(r.code, 0, r.err); const p = path.join(f.root, name); fs.writeFileSync(p, r.out); return p; };
const cmp = (b, c) => spawnSync(process.execPath, [COST, 'compare', '--baseline', b, '--candidate', c, '--json'], { encoding: 'utf8' });

test('S25 compare refuses a --skills-only cut that holds two routes; --skills with --route compares', () => {
  const f = routeFixture();
  const base = costOf(f, 'b.json', '--skills', '0123456');
  const pooled = costOf(f, 'pooled.json', '--skills', 'ba98765');
  assert.equal(JSON.parse(fs.readFileSync(pooled, 'utf8')).rows.length, 24);
  const bad = cmp(base, pooled);
  assert.equal(bad.status, 2, bad.stdout); assert.equal(bad.stderr.trim().split('\n').length, 1); assert.match(bad.stderr, /route/);
  const good = cmp(base, costOf(f, 'r1.json', '--skills', 'ba98765', '--route', R1));
  assert.ok(good.status === 0 || good.status === 3, good.stderr);
  const j = JSON.parse(good.stdout); assert.equal(j.paired, 12); assert.equal(j.median_cand, 700, 'route r2 runs are not summed in as retries'); assert.equal(j.retried_features_cand, 0);
});

test('S26 the filters run before attribution: run lines, tables and the attribution line reflect only the kept runs', () => {
  const f = routeFixture();
  const lines = (a) => run(f, ...a).out.split('\n');
  const runs = (a) => lines(a).filter((l) => l.startsWith('attribution run ')).map((l) => l.split(' ')[2].replace(':', '')).sort();
  assert.deepEqual(runs([]), ['base', 'r1', 'r2']);
  assert.deepEqual(runs(['--route', R1]), ['r1']);
  assert.deepEqual(runs(['--skills', '0123456']), ['base']);
  assert.deepEqual(runs(['--skills', 'ba98765']), ['r1', 'r2']);
  assert.ok(lines(['--route', R1]).some((l) => /^attribution: .* of 8\.4k tokens over 12 features/.test(l)), lines(['--route', R1]).join('\n'));
  assert.ok(lines([]).some((l) => /^attribution: .* of 27\.0k tokens over 36 features/.test(l)));
  assert.equal(JSON.parse(si(f, '--route', R1).out).summary.coverage.features, 12);
  assert.ok(lines(['--route', R1]).some((l) => /^builder\/build \| 12 \|/.test(l)), 'role table counts the kept sessions');
});

test('S27 --route matches the whole string: an author-only difference or a prefix of another route selects nothing else', () => {
  const f = routeFixture();
  const runsOf = (route) => [...new Set(JSON.parse(si(f, '--route', route).out).rows.map((x) => x.run))];
  assert.deepEqual(runsOf(R1), ['r1']);
  assert.deepEqual(runsOf(R2), ['r2']);
  assert.deepEqual(runsOf('builder=claude-sonnet-5;author=claude-haiku-5;evaluator=claude-opus-5'), [], 'a prefix of a valid route is another route');
  assert.deepEqual(runsOf('builder=claude-sonnet;author=default;evaluator=default'), []);
});

test('S28 rows say whether the route is configured: true for a record with models, false for an old record', () => {
  const f = routeFixture();
  const rows = JSON.parse(si(f).out).rows;
  assert.ok(rows.every((x) => typeof x.route_configured === 'boolean'));
  assert.ok(rows.every((x) => x.route_configured === true), 'new records carry models (also {})');
  const recFile = path.join(f.fh, 'records', 'o__r.jsonl');
  const recs = fs.readFileSync(recFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  for (const r of recs.filter((x) => x.run === 'r2')) { delete r.models; r.sessions[0].model = 'claude-opus-5'; }
  for (const r of recs.filter((x) => x.run === 'r1')) r.models = 'claude-sonnet-5';
  fs.writeFileSync(recFile, jl(recs));
  const after = JSON.parse(si(f).out).rows;
  assert.ok(after.filter((x) => x.run === 'r2').every((x) => x.route_configured === false && x.route === 'builder=claude-opus-5;author=default;evaluator=default'));
  assert.ok(after.filter((x) => x.run === 'r1').every((x) => x.route_configured === false), 'a malformed models field is not a configured route');
  assert.ok(after.filter((x) => x.run === 'base').every((x) => x.route_configured === true));
  const [row] = attributeFeatures([R('FEATURE-1', 'r', 0, 1, [])], new Map(), []); assert.equal(row.route_configured, false);
  assert.equal(attributeFeatures([R('FEATURE-1', 'r', 0, 1, [], { models: {} })], new Map(), [])[0].route_configured, true);
});

test('S29 end to end: a legacy baseline (no models, derived routes differ per feature) compared with a configured candidate via --skills cuts', () => {
  const f = routeFixture();
  const recFile = path.join(f.fh, 'records', 'o__r.jsonl');
  const recs = fs.readFileSync(recFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.run === 'base' || x.run === 'r1');
  recs.forEach((r, i) => { if (r.run === 'base') { delete r.models; r.sessions = [S('builder', r.sessions[0].id, 1000, { brief: 'build', model: 'claude-opus-5' }), ...(i % 12 >= 4 ? [S('evaluator', `ev${i}`, 5, { model: 'claude-opus-5' })] : [])]; } });
  fs.writeFileSync(recFile, jl(recs));
  const b = costOf(f, 'lb.json', '--skills', '0123456'); const c = costOf(f, 'lc.json', '--skills', 'ba98765');
  assert.equal(new Set(JSON.parse(fs.readFileSync(b, 'utf8')).rows.map((x) => x.route)).size, 2, 'the derived route differs per feature');
  const r = cmp(b, c);
  assert.ok(r.status === 0 || r.status === 3, r.stderr); assert.equal(JSON.parse(r.stdout).paired, 12);
});

// ---- fix wave I1: each author session is charged to at most ONE record ---------------------------------------------------------
// Rule: over ALL records of the records file (before --skills/--route cut it), an author session of feature F at time `at` goes to the
// record of F whose window [ts_start, ts_end] holds `at` (overlap: the one that started last). A session outside every window (the
// usual case: `factory scenarios` runs before a run) is unattributed and reported, so a one-off authoring before both a baseline and a
// candidate is charged to neither, and a re-authoring inside the candidate period is never charged to the baseline.
test('I1 assignAuthorSessions: the record whose window holds the session, one record each; outside every window unattributed', async () => {
  const { assignAuthorSessions } = await import('../../skills/skill-insights/core/scripts/lib/factory.mjs');
  const recs = [R('FEATURE-1', 'cand', 60, 90, []), R('FEATURE-1', 'base', 0, 30, []), R('FEATURE-2', 'base', 0, 20, []), R('FEATURE-1', 'cand2', 65, 100, [])];
  const sessions = { 'FEATURE-1': [{ id: 'a0', at: T(5), tokens: 1 }, { id: 'a1', at: T(30), tokens: 2 }, { id: 'a2', at: T(45), tokens: 3 }, { id: 'a5', at: T(62), tokens: 8 }, { id: 'a6', at: T(70), tokens: 9 },
    { id: 'a3', at: T(101), tokens: 4 }, { id: 'a4', at: 'not a time', tokens: 5 }],
  'FEATURE-2': [{ id: 'b0', at: T(10), tokens: 6 }], 'FEATURE-3': [{ id: 'c0', at: T(1), tokens: 7 }] };
  const { byRecord, unattributed } = assignAuthorSessions(recs, (f) => sessions[f] || [], ['FEATURE-1', 'FEATURE-2', 'FEATURE-3', 'FEATURE-1']);
  assert.deepEqual(byRecord.get(1).map((s) => s.id), ['a0', 'a1'], 'inside the baseline window (ends inclusive)');
  assert.deepEqual(byRecord.get(0).map((s) => s.id), ['a5'], 'inside the candidate window only');
  assert.deepEqual(byRecord.get(3).map((s) => s.id), ['a6'], 'overlapping windows: the record that started last');
  assert.deepEqual(byRecord.get(2).map((s) => s.id), ['b0']);
  assert.deepEqual(unattributed.map((s) => s.id).sort(), ['a2', 'a3', 'a4', 'c0'], 'between runs, after every run, no time, no record');
  const all = [...byRecord.values()].flat().map((s) => s.id);
  assert.equal(new Set(all).size, all.length, 'no session in two records');
});

function reauthorFixture() {
  const root = tmpDir('si-reauthor-');
  const projects = path.join(root, 'projects'); const one = path.join(projects, '-Users-x-clone'); fs.mkdirSync(one, { recursive: true });
  fs.writeFileSync(path.join(one, 'ba.jsonl'), jl([asst('ba1', 10, U(1000))]));
  fs.writeFileSync(path.join(one, 'ca.jsonl'), jl([asst('ca1', 52, U(700))]));
  const AU = [['au1', 1, 300], ['au0', 20, 100], ['au2', 55, 500], ['au3', 59, 50]]; // before any record, in base, in cand, after all
  for (const [id, min, n] of AU) fs.writeFileSync(path.join(one, `${id}.jsonl`), jl([asst(`${id}m`, min, U(n))]));
  const fh = path.join(root, 'fh'); fs.mkdirSync(path.join(fh, 'records', 'o__r'), { recursive: true });
  const stamp = (sha) => ({ skills: { 'delivery-orchestrator': { version: '1', sha } } });
  fs.writeFileSync(path.join(fh, 'records', 'o__r.jsonl'), jl([
    R('FEATURE-1', 'base', 5, 30, [S('builder', 'ba', 1000, { brief: 'build' })], stamp('aaaaaaaaaaaa')),
    R('FEATURE-1', 'cand', 50, 58, [S('builder', 'ca', 700, { brief: 'build' })], stamp('bbbbbbbbbbbb')),
  ]));
  fs.writeFileSync(path.join(fh, 'records', 'o__r', 'author-usage.jsonl'), jl(AU.map(([id, min, n]) => ({ at: T(min), feature: 'FEATURE-1', id, in: n, out: 0, cache_create: 0, cache_read: 0, turns: 1 }))));
  return { projects, fh };
}
test('I1 CLI: a re-authoring in the candidate period is not charged to the baseline cut; sessions outside every window are reported', () => {
  const f = reauthorFixture();
  const env = { ...process.env, FACTORY_HOME: f.fh };
  const cut = (sha) => { const r = spawnSync('node', [SI, 'runs-factory', '--projects-dir', f.projects, '--repo', 'o/r', '--skills', sha, '--json'], { encoding: 'utf8', env }); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  const base = cut('aaaaaaa'); const cand = cut('bbbbbbb');
  assert.equal(base.rows.length, 1); assert.equal(cand.rows.length, 1);
  assert.equal(base.rows[0].stages.author, 100, 'only the session inside the baseline window; not the candidate re-authoring, not the earlier one');
  assert.equal(base.rows[0].tokens, 1100);
  assert.equal(cand.rows[0].stages.author, 500, 'the re-authoring, once');
  assert.equal(cand.rows[0].tokens, 1200);
  assert.deepEqual(base.summary.author_unattributed, { sessions: 2, tokens: 350 }, 'before any record (300) and after every record (50): reported, not dropped');
  assert.deepEqual(cand.summary.author_unattributed, { sessions: 2, tokens: 350 });
  const text = spawnSync('node', [SI, 'runs-factory', '--projects-dir', f.projects, '--repo', 'o/r'], { encoding: 'utf8', env }).stdout;
  assert.match(text, /2 author session\(s\) \(350 recorded tokens\) fall outside every record window/);
});

test('T3 rows carry the record ts_end as a validated ISO string (null otherwise), so cost.mjs can order attempts', () => {
  const rows = attributeFeatures([R('FEATURE-1', 'r1', 0, 10, []), R('FEATURE-2', 'r1', 0, 10, [], { ts_end: 'not a time' }), R('FEATURE-3', 'r1', 0, 10, [], { ts_end: { x: 1 } })], new Map(), []);
  assert.equal(rows[0].ts_end, T(10));
  assert.equal(rows[1].ts_end, null); assert.equal(rows[2].ts_end, null);
  const f = fixture();
  const { rows: cli } = JSON.parse(run(f, '--json').out);
  assert.deepEqual(cli.map((r) => r.ts_end).sort(), [T(30), T(50)]);
});
