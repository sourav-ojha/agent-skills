// Author-usage records (Phase 1b.2, U49): FACTORY_HOME/records/<key>/author-usage.jsonl, summed per feature, counted in the verification
// cap and the run record's author_tokens. Unit tests of lib/usage.mjs plus the budget and run-record seams; no model, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCRIPTS } from './factory-world.mjs';

const imp = (p) => import(pathToFileURL(path.join(SCRIPTS, p)).href);
const U = await imp('lib/usage.mjs');
const RR = await imp('lib/runrecord.mjs');
const FX = await imp('factory.mjs');

const KEY = 'o__r';
const rec = (feature, over = {}) => ({ at: '2026-11-29T10:00:00.000Z', feature, in: 100, out: 50, cache_create: 25, cache_read: 9000, turns: 12, ...over });
const home = (t) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ui-au-'))); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const file = (h) => path.join(h, 'records', KEY, 'author-usage.jsonl');

test('two author sessions of one feature sum; another feature\'s lines are ignored; the directory is private', (t) => {
  const h = home(t);
  U.appendAuthorUsage(h, KEY, rec('FEATURE-001'));
  U.appendAuthorUsage(h, KEY, rec('FEATURE-001', { in: 1, out: 2, cache_create: 3, cache_read: 4, turns: 5 }));
  U.appendAuthorUsage(h, KEY, rec('FEATURE-002', { in: 7777 }));
  assert.deepEqual(U.readAuthorUsage(h, KEY, 'FEATURE-001'), { in: 101, out: 52, cache_create: 28, cache_read: 9004, turns: 17 });
  assert.equal(U.readAuthorUsage(h, KEY, 'FEATURE-002').in, 7777);
  assert.deepEqual(U.readAuthorUsage(h, KEY, 'FEATURE-009'), { in: 0, out: 0, cache_create: 0, cache_read: 0, turns: 0 });
  assert.equal(fs.statSync(path.dirname(file(h))).mode & 0o777, 0o700);
});

test('a truncated last line is skipped, the complete lines still count, and the next append starts on its own line', (t) => {
  const h = home(t);
  U.appendAuthorUsage(h, KEY, rec('FEATURE-001'));
  fs.appendFileSync(file(h), '{"at":"2026-11-29T10:00:00.000Z","feature":"FEATURE-001","in":5');
  assert.equal(U.readAuthorUsage(h, KEY, 'FEATURE-001').in, 100, 'the partial line adds nothing');
  U.appendAuthorUsage(h, KEY, rec('FEATURE-001', { in: 10 }));
  assert.equal(U.readAuthorUsage(h, KEY, 'FEATURE-001').in, 110, 'the append after a crash is not glued to the partial line');
});

test('wrong-shaped lines (negative, fractional, string, missing field, bad feature id) are skipped', (t) => {
  const h = home(t);
  U.appendAuthorUsage(h, KEY, rec('FEATURE-001'));
  const bad = [rec('FEATURE-001', { in: -1 }), rec('FEATURE-001', { out: 1.5 }), rec('FEATURE-001', { turns: '3' }), rec('nope'), { feature: 'FEATURE-001' }];
  for (const b of bad) fs.appendFileSync(file(h), `${JSON.stringify(b)}\n`);
  fs.appendFileSync(file(h), 'not json\n[]\nnull\n');
  assert.equal(U.readAuthorUsage(h, KEY, 'FEATURE-001').in, 100);
});

test('append refuses a symlinked directory or file and an invalid record; the reader reads such a store as empty', (t) => {
  const h = home(t); const other = home(t);
  fs.mkdirSync(path.join(h, 'records'), { recursive: true });
  fs.symlinkSync(other, path.join(h, 'records', KEY));
  assert.throws(() => U.appendAuthorUsage(h, KEY, rec('FEATURE-001')), /symlink|not a directory/);
  assert.equal(U.readAuthorUsage(h, KEY, 'FEATURE-001').in, 0);
  const h2 = home(t);
  U.appendAuthorUsage(h2, KEY, rec('FEATURE-001'));
  const target = path.join(h2, 'elsewhere'); fs.writeFileSync(target, `${JSON.stringify(rec('FEATURE-001', { in: 999 }))}\n`);
  fs.rmSync(file(h2)); fs.symlinkSync(target, file(h2));
  assert.throws(() => U.appendAuthorUsage(h2, KEY, rec('FEATURE-001')));
  assert.equal(U.readAuthorUsage(h2, KEY, 'FEATURE-001').in, 0, 'a symlinked file is never followed');
  assert.throws(() => U.appendAuthorUsage(h2, KEY, rec('FEATURE-001', { in: -1 })), /invalid/);
  assert.throws(() => U.appendAuthorUsage(h2, '../x', rec('FEATURE-001')), /invalid repo key/);
});

test('verifyUsage adds tokensOf(author) to the evaluator tokens; cache_read never counts', () => {
  const f = { sessions: [{ role: 'evaluator', in: 1000, out: 0, cache_create: 0, cache_read: 5 }, { role: 'builder', in: 9999 }] };
  assert.equal(U.verifyUsage(f), 1000);
  assert.equal(U.verifyUsage(f, { in: 10, out: 20, cache_create: 30, cache_read: 99999 }), 1060);
  assert.equal(U.verifyUsage(f, null), 1000);
});

test('enforceBudget: a feature whose author usage alone exceeds the verification cap is held at the preflight; none means no change', (t) => {
  const h = home(t);
  const ctx = { fh: h, key: KEY, policy: { budgets: { feature: { tokens: 1000, turns: 400, verify_tokens: 5000 } } }, local: { budgets: { day_tokens: null } }, deps: { clock: { now: () => Date.now() } } };
  const f = { id: 'FEATURE-001', sessions: [] };
  assert.equal(FX.enforceBudget(ctx, f, 'evaluator'), null, 'no records: nothing counted');
  U.appendAuthorUsage(h, KEY, rec('FEATURE-001', { in: 3000, out: 1500, cache_create: 500, cache_read: 1e9 }));
  assert.deepEqual(FX.enforceBudget(ctx, f, 'evaluator'), { step: 'session', kind: 'budget', scope: 'feature', dim: 'verify_tokens', used: 5000, cap: 5000 });
  assert.equal(FX.enforceBudget(ctx, { id: 'FEATURE-002', sessions: [] }, 'evaluator'), null, 'another feature is unaffected');
  assert.equal(FX.enforceBudget(ctx, f, 'builder'), null, 'author tokens are not builder tokens');
});

test('run record: author_tokens is the sum of the records and verify_tokens includes it; no records is 0; no author input stays null', () => {
  const f = { id: 'FEATURE-001', state: 'merged', sessions: [{ role: 'evaluator', in: 400, out: 0, cache_create: 0, cache_read: 0, turns: 1 }] };
  const none = RR.buildRecord({ q: {}, f, run: 'r', project: 'p', skills: {}, author: { in: 0, out: 0, cache_create: 0, cache_read: 0, turns: 0 } });
  assert.equal(none.author_tokens, 0); assert.equal(none.verify_tokens, 400);
  const r = RR.buildRecord({ q: {}, f, run: 'r', project: 'p', skills: {}, author: { in: 100, out: 50, cache_create: 25, cache_read: 9000, turns: 12 } });
  assert.equal(r.author_tokens, 175); assert.equal(r.verify_tokens, 575);
  assert.equal(RR.buildRecord({ q: {}, f, run: 'r', project: 'p', skills: {} }).author_tokens, null);
  assert.equal(RR.buildRecord({ q: {}, f, run: 'r', project: 'p', skills: {}, author: { in: -5, out: 'x', cache_create: 1.5 } }).author_tokens, 0, 'a malformed record is dropped, not copied');
});

test('an author line may carry a session id: it round-trips through readAuthorSessions and the sums are unchanged', (t) => {
  const h = home(t);
  U.appendAuthorUsage(h, KEY, rec('FEATURE-001', { id: 'sess-1' }));
  U.appendAuthorUsage(h, KEY, rec('FEATURE-001'));
  U.appendAuthorUsage(h, KEY, rec('FEATURE-001', { id: 'bad id; x' }));
  U.appendAuthorUsage(h, KEY, rec('FEATURE-002', { id: 'sess-2' }));
  assert.deepEqual(U.readAuthorSessions(h, KEY, 'FEATURE-001'), [{ id: 'sess-1', at: '2026-11-29T10:00:00.000Z', tokens: 175 }], 'the time is kept so si can attribute each session to one record (fix wave I1)');
  assert.deepEqual(U.readAuthorUsage(h, KEY, 'FEATURE-001'), { in: 300, out: 150, cache_create: 75, cache_read: 27000, turns: 36 });
  assert.deepEqual(U.readAuthorSessions(h, KEY, 'FEATURE-009'), []);
  assert.ok(!fs.readFileSync(file(h), 'utf8').includes('bad id'));
});
