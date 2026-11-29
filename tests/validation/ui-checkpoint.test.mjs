// The checkpoint of a ui verification (U31): FACTORY_HOME/checkpoints/<key>/<ID>.<sha>.json. Unit tests of lib/checkpoint.mjs; the
// verifier's use of it (interruption keeps it, the next run reuses it, a verdict removes it) is in ui-scenarios-verify.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO } from './helpers.mjs';

const CP = await import(path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib', 'checkpoint.mjs'));
const KEY = 'o__r', ID = 'FEATURE-001', SHA = 'a'.repeat(40);
const H = (c) => `sha256:${c.repeat(64)}`;
const WANT = { scenarios_hash: H('1'), criteria_hash: H('2'), evaluator_hash: H('3') };
const doc = (over = {}) => ({ sha: SHA, ...WANT, runs: [{ id: 'S-1', run: 1, status: 'pass' }, { id: 'S-2', run: 1, status: 'fail', family: 'content' }], ...over });

function home(t) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ui-cp-')));
  const prev = process.env.FACTORY_HOME; process.env.FACTORY_HOME = d;
  t.after(() => { if (prev === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = prev; fs.rmSync(d, { recursive: true, force: true }); });
  return d;
}
const file = (h) => path.join(h, 'checkpoints', KEY, `${ID}.${SHA}.json`);

test('a written checkpoint reads back with the same runs, and the directory is private', (t) => {
  const h = home(t);
  CP.writeCheckpoint(KEY, ID, doc());
  assert.deepEqual(CP.readCheckpoint(KEY, ID, SHA, WANT), { runs: doc().runs });
  assert.equal(fs.statSync(path.dirname(file(h))).mode & 0o777, 0o700);
});

test('each of the sha and the three hashes, changed alone, makes the read null', (t) => {
  home(t);
  CP.writeCheckpoint(KEY, ID, doc());
  for (const k of ['scenarios_hash', 'criteria_hash', 'evaluator_hash']) assert.equal(CP.readCheckpoint(KEY, ID, SHA, { ...WANT, [k]: H('9') }), null, k);
  assert.equal(CP.readCheckpoint(KEY, ID, 'b'.repeat(40), WANT), null, 'another sha is another file');
  assert.equal(CP.readCheckpoint(KEY, ID, SHA, null), null, 'no hashes to match');
});

test('evaluatorHash: the prompt and the effective model both change it; a missing model is the literal default', () => {
  const a = CP.evaluatorHash({ promptText: 'p', effectiveModel: 'm1' });
  assert.match(a, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(a, CP.evaluatorHash({ promptText: 'p', effectiveModel: 'm2' }), 'a model switch (the fallback model) restarts the runs');
  assert.notEqual(a, CP.evaluatorHash({ promptText: 'p2', effectiveModel: 'm1' }), 'an edited prompt restarts the runs');
  assert.equal(CP.evaluatorHash({ promptText: 'p', effectiveModel: null }), CP.evaluatorHash({ promptText: 'p', effectiveModel: 'default' }));
  assert.throws(() => CP.evaluatorHash({ promptText: 5 }), TypeError);
});

test('a damaged or hostile file reads as null and never throws: symlink, over 1 MiB, bad JSON, wrong types, extra keys, another sha inside', (t) => {
  const h = home(t);
  CP.writeCheckpoint(KEY, ID, doc());
  const f = file(h), good = fs.readFileSync(f, 'utf8');
  const put = (text) => fs.writeFileSync(f, text);
  put('{"sha":'); assert.equal(CP.readCheckpoint(KEY, ID, SHA, WANT), null, 'truncated JSON');
  put(JSON.stringify({ ...JSON.parse(good), extra: 1 })); assert.equal(CP.readCheckpoint(KEY, ID, SHA, WANT), null, 'extra key');
  put(JSON.stringify(doc({ runs: 'x' }))); assert.equal(CP.readCheckpoint(KEY, ID, SHA, WANT), null, 'runs is not an array');
  put(JSON.stringify(doc({ runs: [{ id: 'S-1', run: 3, status: 'pass' }] }))); assert.equal(CP.readCheckpoint(KEY, ID, SHA, WANT), null, 'run number out of range');
  put(JSON.stringify(doc({ runs: [{ id: 'S-1', run: 1, status: 'maybe' }] }))); assert.equal(CP.readCheckpoint(KEY, ID, SHA, WANT), null, 'unknown status');
  put(JSON.stringify(doc({ runs: [{ id: 'S-1', run: 1, status: 'fail', family: 'because' }] }))); assert.equal(CP.readCheckpoint(KEY, ID, SHA, WANT), null, 'unknown family');
  put(JSON.stringify(doc({ sha: 'c'.repeat(40) }))); assert.equal(CP.readCheckpoint(KEY, ID, SHA, WANT), null, 'the file names another sha');
  put(' '.repeat(2 * 1024 * 1024)); assert.equal(CP.readCheckpoint(KEY, ID, SHA, WANT), null, 'over 1 MiB');
  fs.rmSync(f); fs.writeFileSync(path.join(h, 'real.json'), good); fs.symlinkSync(path.join(h, 'real.json'), f);
  assert.equal(CP.readCheckpoint(KEY, ID, SHA, WANT), null, 'a symlink is never followed');
  fs.rmSync(f); assert.equal(CP.readCheckpoint(KEY, ID, SHA, WANT), null, 'missing');
});

test('writing refuses an invalid document and a symlinked directory; removing a missing file is fine and a symlink is removed as a link', (t) => {
  const h = home(t);
  assert.throws(() => CP.writeCheckpoint(KEY, ID, doc({ runs: [{ id: 'bad', run: 1, status: 'pass' }] })), /invalid checkpoint/);
  assert.throws(() => CP.writeCheckpoint(KEY, ID, { ...doc(), extra: 1 }), /invalid checkpoint/);
  fs.mkdirSync(path.join(h, 'elsewhere')); fs.symlinkSync(path.join(h, 'elsewhere'), path.join(h, 'checkpoints'));
  assert.throws(() => CP.writeCheckpoint(KEY, ID, doc()), /symlink/);
  assert.deepEqual(fs.readdirSync(path.join(h, 'elsewhere')), [], 'nothing written through the link');
  fs.rmSync(path.join(h, 'checkpoints'));
  CP.removeCheckpoint(KEY, ID, SHA); // missing: no error
  CP.writeCheckpoint(KEY, ID, doc());
  CP.removeCheckpoint(KEY, ID, SHA);
  assert.equal(fs.existsSync(file(h)), false);
});

test('the write is atomic: no temporary file is left next to it', (t) => {
  const h = home(t);
  CP.writeCheckpoint(KEY, ID, doc());
  CP.writeCheckpoint(KEY, ID, doc({ runs: [{ id: 'S-1', run: 1, status: 'pass' }] }));
  assert.deepEqual(fs.readdirSync(path.dirname(file(h))), [`${ID}.${SHA}.json`]);
});
