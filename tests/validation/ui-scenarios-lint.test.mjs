// Lint for `ui` scenarios: shape (contract-free), contract binding, canary rule, kind rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { REPO } from './helpers.mjs';

const lib = (f) => import(path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib', f));
const sc = await lib('scenarios.mjs');

const crit = (o = {}) => ({
  ok: true, errors: [], ac: [{ id: 'AC-1' }], ec: [], er: [], contract: [], cliContract: [],
  uiContract: [{ segs: ['projects'], params: false }, { segs: ['projects', '<id>'], params: true }], ...o,
});
const NO_CONTRACT = () => crit({ uiContract: [] });
const HASH = 'sha256:abc';
const CANARY = 'fx-abc123';
const ui = (o = {}) => ({
  id: 'S-1', covers: ['AC-1'], kind: 'ui', start: '/projects',
  steps: ['Open the page'], expect: ['The page lists projects'], ...o,
});
const withSetup = (o = {}) => ui({ setup: [`Create a project named ${CANARY}`], expect: [`The list shows ${CANARY}`], ...o });
const lint = (scenarios, criteria = crit()) => sc.lintScenarios({ criteria_hash: HASH, canary: CANARY, scenarios }, criteria, HASH);
// A scenario that carries the canary somewhere so the doc-level canary rule is not what is being tested.
const withCanary = (o = {}) => ui({ expect: [`The page shows ${CANARY}`], ...o });
const refused = (s, criteria, re) => {
  const r = lint([s], criteria);
  assert.equal(r.ok, false, JSON.stringify(s));
  assert.ok(r.problems.some((p) => p.includes('S-1')), `label in: ${r.problems}`);
  if (re) assert.ok(r.problems.some((p) => re.test(p)), `${re} in: ${r.problems}`);
  return r;
};

test('valid ui scenarios lint clean, with and without start, setup and viewport', () => {
  assert.deepEqual(lint([withCanary()]), { ok: true, problems: [] });
  assert.deepEqual(lint([withCanary({ start: undefined })]), { ok: true, problems: [] });
  assert.deepEqual(lint([withSetup({ viewport: 'mobile' })]), { ok: true, problems: [] });
  assert.deepEqual(lint([withCanary({ viewport: 'desktop' })]), { ok: true, problems: [] });
});

test('U1: unknown keys, wrong types and missing parts are refused', () => {
  for (const s of [withCanary({ extra: 1 }), withCanary({ steps: [] }), withCanary({ expect: [] }), withCanary({ steps: 'x' }), withCanary({ setup: 'x' }),
    withCanary({ steps: [''] }), withCanary({ steps: ['  '] }), withCanary({ steps: [5] }), withCanary({ request: { method: 'GET', path: '/' } })]) refused(s);
});

test('expect entries: string or exactly { absent: <non-empty string> }', () => {
  assert.deepEqual(lint([ui({ expect: [`The page shows ${CANARY}`, { absent: 'The deleted project' }] })]), { ok: true, problems: [] });
  for (const e of [{ absent: '' }, { absent: 1 }, { absent: 'x', more: 1 }, { absent: '  ' }, { absent: 'x'.repeat(501) }, {}, { present: 'x' }, null, 5, ['x']]) {
    refused(ui({ expect: [`Shows ${CANARY}`, e] }));
  }
});

test('U2: counts, entry size and total size', () => {
  const n = (k, f) => Array.from({ length: k }, (_, i) => f(i));
  assert.equal(lint([withCanary({ steps: n(20, (i) => `s${i}`) })]).ok, true);
  refused(withCanary({ steps: n(21, (i) => `s${i}`) }));
  assert.equal(lint([ui({ expect: [`${CANARY}`, ...n(9, (i) => `e${i}`)] })]).ok, true);
  refused(ui({ expect: [`${CANARY}`, ...n(10, (i) => `e${i}`)] }));
  assert.equal(lint([withSetup({ setup: [`n ${CANARY}`, ...n(19, (i) => `u${i}`)] })]).ok, true);
  refused(withSetup({ setup: [`n ${CANARY}`, ...n(20, (i) => `u${i}`)] }));
  assert.equal(lint([withCanary({ steps: ['x'.repeat(500)] })]).ok, true);
  refused(withCanary({ steps: ['x'.repeat(501)] }));
  // 8 KiB across all three, counted in UTF-8 bytes: 17 entries of 500 two-byte characters is over; 8192 bytes exactly is fine.
  refused(withCanary({ steps: n(9, () => 'é'.repeat(500)), expect: [`${CANARY}`] }));
  const ok = withCanary({ steps: [...n(16, () => 'a'.repeat(500))], expect: [`${CANARY} ${'a'.repeat(182)}`] });
  assert.equal(lint([ok]).ok, true);
  refused(withCanary({ steps: [...n(16, () => 'a'.repeat(500))], expect: [`${CANARY} ${'a'.repeat(183)}`] }));
});

test('U2: at most 10 ui scenarios per feature', () => {
  const acs = crit({ ac: ['AC-1', 'AC-2', 'AC-3', 'AC-4'].map((id) => ({ id })) });
  const many = (k) => Array.from({ length: k }, (_, i) => withCanary({ id: `S-${i + 1}`, covers: [`AC-${(i % 4) + 1}`] }));
  assert.deepEqual(lint(many(10), acs), { ok: true, problems: [] }, 'ten is allowed');
  const r = lint(many(11), acs);
  assert.ok(r.problems.some((p) => p === 'has 11 ui scenarios (max 10)'), r.problems.join('|'));
});

test('U3/I8: start must be a fixed contract entry, exactly', () => {
  refused(withCanary({ start: '/projects/1' }), crit(), /start/);
  refused(withCanary({ start: '/projects/<id>' }), crit(), /start/);
  refused(withCanary({ start: '/other' }), crit(), /start/);
  refused(withCanary({ start: '/projects?x=1' }), crit(), /start/);
  refused(withCanary({ start: 'projects' }), crit(), /start/);
  refused(withCanary({ start: '/projects/' }), crit(), /start/);
  refused(withCanary({ start: 5 }), crit(), /start/);
  assert.equal(lint([withCanary({ start: '/projects' })]).ok, true);
});

test('U4: without a UI contract start is absent or "/"; with an HTTP or CLI contract ui is refused', () => {
  assert.deepEqual(lint([withCanary({ start: undefined })], NO_CONTRACT()), { ok: true, problems: [] });
  assert.deepEqual(lint([withCanary({ start: '/' })], NO_CONTRACT()), { ok: true, problems: [] });
  refused(withCanary({ start: '/projects' }), NO_CONTRACT(), /start/);
  const http = { contract: [{ method: 'GET', path: '/api/x' }], uiContract: [] };
  refused(withCanary({ start: undefined }), crit(http), /ui scenario needs a UI contract in the spec/);
  refused(withCanary({ start: undefined }), crit({ uiContract: [], cliContract: [{ words: ['a'] }] }), /ui scenario needs a UI contract in the spec/);
  // HTTP contract plus a UI contract is fine for ui scenarios.
  assert.equal(lint([withCanary()], crit({ contract: [{ method: 'GET', path: '/api/x' }] })).ok, true);
});

test('U5: kinds may be all api, all cli, all ui or api plus ui; cli with ui mixes kinds', () => {
  const api = { id: 'S-2', covers: ['AC-1'], kind: 'api', request: { method: 'GET', path: '/api/x' }, assert: [{ status: 200 }, { json_path: '$.a', equals: CANARY }] };
  const cliS = { id: 'S-3', covers: ['AC-1'], kind: 'cli', run: { args: ['a'] }, assert: [{ exit: 0 }, { stdout: { contains: CANARY } }] };
  const c = crit({ contract: [{ method: 'GET', path: '/api/x' }], cliContract: [{ words: ['a'] }] });
  const run = (...s) => lint(s, c);
  assert.ok(!run(withCanary(), api).problems.some((p) => /mixes kinds/.test(p)), 'api plus ui');
  assert.ok(!run(api, cliS).problems.some((p) => /mixes kinds/.test(p)), 'api plus cli is the verifier\'s refusal, as before');
  assert.ok(run(withCanary(), cliS).problems.some((p) => /mixes kinds/.test(p)));
  assert.ok(!run(cliS).problems.some((p) => /mixes kinds/.test(p)));
});

test('U6: a scenario with setup needs the canary in setup and in an expect entry, absence entries included', () => {
  assert.deepEqual(lint([withSetup()]), { ok: true, problems: [] });
  assert.deepEqual(lint([withSetup({ expect: [{ absent: `The project ${CANARY}` }] })]), { ok: true, problems: [] }, 'absence counts as expect');
  refused(withSetup({ setup: ['Create a project'] }), crit(), /canary/);
  refused(withSetup({ expect: ['The list shows a project'] }), crit(), /canary/);
  refused(withSetup({ expect: [{ absent: 'a project' }] }), crit(), /canary/);
  assert.ok(!lint([withCanary({ setup: [] })]).problems.some((p) => /canary in setup/.test(p)), 'empty setup needs no canary in setup');
  // The canary only in steps does not satisfy the rule.
  refused(withSetup({ setup: ['Create one'], steps: [`Type ${CANARY}`] }), crit(), /canary/);
});

test('a marker-bearing absent entry and a marker-bearing presence entry contradict each other', () => {
  refused(withSetup({ expect: [`The project ${CANARY} is listed`, { absent: `Reopen ${CANARY}` }] }), crit(), /both present and absent/);
  assert.deepEqual(lint([withSetup({ expect: [`The project ${CANARY} is listed`, { absent: 'Reopen' }] })]), { ok: true, problems: [] }, 'an absent entry without the marker is fine');
});

test('a stated length must match the text it describes', () => {
  const w80 = 'a'.repeat(80);
  refused(withCanary({ steps: [`Type the title ${'a'.repeat(81)} (80 characters in total)`] }), crit(), /states 80 characters/);
  assert.equal(lint([withCanary({ steps: [`Type the title ${w80} (80 characters in total)`] })]).ok, true);
  assert.equal(lint([withCanary({ steps: [`Type "${w80}" (80 characters)`] })]).ok, true, 'a quoted segment of the stated length is fine');
});

test('U7: no URL scheme in any ui string', () => {
  for (const t of ['Go to http://x.test', 'open javascript:alert(1)', 'DATA:text/html,x', 'load file:///etc/passwd', 'see HTTPS://a.b', 'a ftp://x', 'JaVaScRiPt:1']) {
    refused(withCanary({ steps: [t] }), crit(), /scheme/);
    refused(withCanary({ expect: [`${CANARY} ${t}`] }), crit(), /scheme/);
    refused(withSetup({ setup: [`${CANARY} ${t}`] }), crit(), /scheme/);
    refused(withCanary({ expect: [`${CANARY}`, { absent: t }] }), crit(), /scheme/);
  }
  assert.equal(lint([withCanary({ steps: ['Click the Data tab', 'Open the file menu: choose Save'] })]).ok, true);
});

test('U9: viewport is desktop or mobile', () => {
  for (const v of ['tablet', '', 5, null, 'Desktop', 'constructor', '__proto__']) refused(withCanary({ viewport: v }), crit(), /viewport/);
});

test('problems carry IDs and counts only, never scenario text', () => {
  const r = lint([withCanary({ steps: ['SECRET-STEP http://evil.test'], expect: [`${CANARY} SECRET-EXPECT`], start: '/SECRET-PATH' })]);
  assert.equal(r.ok, false);
  for (const p of r.problems) assert.ok(!/SECRET|evil/.test(p), p);
});

test('validUiShape is contract-free; validUiScenario binds the contract', () => {
  assert.equal(sc.validUiShape(ui({ start: '/not/in/any/contract' })), true);
  assert.equal(sc.validUiShape(ui({ start: '/a?b' })), false);
  assert.equal(sc.validUiShape(ui({ viewport: 'tablet' })), false);
  assert.equal(sc.validUiShape(null), false);
  assert.equal(sc.validUiShape(ui({ expect: [{ absent: 'x' }, 'y'] })), true);
  assert.deepEqual(sc.validUiScenario(ui(), crit()), []);
  assert.ok(sc.validUiScenario(ui({ start: '/projects/1' }), crit()).length > 0);
  assert.ok(sc.validUiScenario(ui({ start: undefined }), crit({ contract: [{ method: 'GET', path: '/x' }], uiContract: [] })).length > 0);
});

test('a today-shaped ui doc (no start) lints clean on a no-contract spec', () => {
  const today = { id: 'S-1', covers: ['AC-1'], kind: 'ui', setup: [`Create ${CANARY}`], steps: ['Open the list'], expect: [`Shows ${CANARY}`] };
  assert.deepEqual(lint([today], NO_CONTRACT()), { ok: true, problems: [] });
  assert.deepEqual(lint([today], { ...NO_CONTRACT(), uiContract: undefined }), { ok: true, problems: [] });
});
