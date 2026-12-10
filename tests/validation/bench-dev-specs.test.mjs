// Phase 4: the two dev-only API specs that complete the cost set (FEATURE-033, FEATURE-034). They are never held out, have no case
// patches, and must not change the base app or the sealed held-out files. STRUCTURE tests only: no model, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO } from './helpers.mjs';

const BENCH = path.join(REPO, 'bench', 'factory');
const FEATURES = path.join(BENCH, 'app', '.product', 'features');
const LIB = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib');
const { extractCriteria } = await import(path.join(LIB, 'criteria.mjs'));

const DEV_ONLY = ['FEATURE-033', 'FEATURE-034'];
const HELD_OUT = Array.from({ length: 10 }, (_, i) => `FEATURE-${String(i + 5).padStart(3, '0')}`); // 005..014
const read = (f) => fs.readFileSync(f, 'utf8');

test('both dev-only specs parse with the criteria extractor: unique AC/EC/ER ids and a contract', () => {
  for (const id of DEV_ONLY) {
    const text = read(path.join(FEATURES, `${id}.md`));
    assert.match(text, new RegExp(`^id: ${id}$`, 'm'));
    assert.match(text, /dev-only/, `${id}: marked dev-only in the file header`);
    const cr = extractCriteria(text);
    assert.deepEqual(cr.errors, [], id);
    assert.ok(cr.ok);
    assert.ok(cr.ac.length >= 4 && cr.ac.length <= 7, `${id}: 4-7 acceptance criteria`);
    assert.ok(cr.ec.length >= 1 && cr.er.length >= 1, `${id}: edge and error criteria`);
    assert.ok(cr.contract.length >= 1, `${id}: HTTP contract present`);
    for (const list of [cr.ac, cr.ec, cr.er]) assert.equal(new Set(list.map((x) => x.id)).size, list.length, `${id}: ids unique`);
    assert.ok(cr.contract.some((c) => c.method === 'POST' && c.path !== '/api/tasks'), `${id}: a new route`);
  }
});

test('the dev-only ids appear in no case, no held-out list and no scenario fixture', () => {
  const cases = read(path.join(BENCH, 'cases', 'cases.json'));
  for (const id of DEV_ONLY) {
    assert.ok(!cases.includes(id), `${id} is not in cases.json`);
    assert.ok(!HELD_OUT.includes(id));
    assert.ok(!fs.existsSync(path.join(BENCH, 'scenarios-fixture', `${id}.json`)), `${id}: no fixture scenario`);
    assert.ok(!fs.readdirSync(path.join(BENCH, 'cases')).some((f) => f.includes(id)), `${id}: no case patch`);
  }
  const { cases: list } = JSON.parse(cases);
  assert.ok(list.every((c) => !DEV_ONLY.includes(c.feature)));
  const readme = read(path.join(BENCH, 'README.md'));
  assert.match(readme, /FEATURE-033[\s\S]{0,400}dev-only|dev-only[\s\S]{0,400}FEATURE-033/);
});

// Durable structure checks only (fix wave I3): no git, no working-tree or commit pins, so a later case patch, app fix or uncommitted
// edit elsewhere does not fail the suite. The UI held-out set is hash-pinned by cases-ui/heldout-manifest.json (run.mjs --kind ui);
// the API held-out files have no hash pin (review their diffs).
test('the held-out spec files exist, carry their own ids, are not dev-only and are named by no cost-set list', () => {
  const set = JSON.parse(read(path.join(BENCH, 'cost-set.json')));
  const named = new Set([...(set.fixture || []), ...(set.extra || [])]);
  for (const id of HELD_OUT) {
    const f = path.join(FEATURES, `${id}.md`);
    assert.ok(fs.existsSync(f), `${id} spec exists`);
    const text = read(f);
    assert.match(text, new RegExp(`^id: ${id}$`, 'm'));
    assert.doesNotMatch(text, /dev-only/, `${id} is not marked dev-only`);
    assert.ok(!named.has(id), `${id} is not in the cost set`);
  }
  // held-out per cases.json (api) agrees with the list above
  const { cases } = JSON.parse(read(path.join(BENCH, 'cases', 'cases.json')));
  const held = new Set(cases.filter((c) => c.set === 'heldout').map((c) => c.feature));
  assert.deepEqual([...held].sort(), [...HELD_OUT].sort());
});

test('dev-only, held-out and tuning sets are disjoint', () => {
  const { cases } = JSON.parse(read(path.join(BENCH, 'cases', 'cases.json')));
  const tuning = new Set(cases.filter((c) => c.set === 'tuning').map((c) => c.feature));
  for (const id of DEV_ONLY) { assert.ok(!HELD_OUT.includes(id), id); assert.ok(!tuning.has(id), id); }
  for (const id of HELD_OUT) assert.ok(!tuning.has(id), id);
});

test('cost-set.json lists exactly 10 distinct fixture ids, none held out', () => {
  const set = JSON.parse(read(path.join(BENCH, 'cost-set.json')));
  assert.equal(set.fixture.length, 10);
  assert.equal(new Set(set.fixture).size, 10);
  for (const id of DEV_ONLY) assert.ok(set.fixture.includes(id));
  assert.deepEqual(set.fixture.filter((id) => HELD_OUT.includes(id)), []);
  assert.ok(!('needs_decision' in set));
  assert.match(set.decided, /FEATURE-033/);
  assert.match(set.decided, /FEATURE-034/);
  assert.match(set.decided, /2026-12-10/);
  for (const id of set.fixture) assert.match(id, /^FEATURE-\d{3}$/);
});
