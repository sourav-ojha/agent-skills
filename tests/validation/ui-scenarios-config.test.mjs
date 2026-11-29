// app.ui, the evaluator config keys and validUiPath.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { REPO } from './helpers.mjs';

const LIB = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib');
const { parseConfig } = await import(path.join(LIB, 'config.mjs'));
const { validUiPath } = await import(path.join(LIB, 'criteria.mjs'));
const { FACTORY_KEYS } = await import(path.join(LIB, 'factorycheck.mjs'));
const withUi = (ui) => parseConfig({ app: { ui } });

test('app.ui: absent is null, {} defaults the entry, a path is kept', () => {
  assert.equal(parseConfig({}).config.app.ui, null);
  assert.deepEqual(withUi({}).errors, []);
  assert.deepEqual(withUi({}).config.app.ui, { entry: '/' });
  assert.deepEqual(withUi({ entry: '/projects' }).config.app.ui, { entry: '/projects' });
  assert.equal(withUi(null).config.app.ui, null);
});

test('app.ui refuses bad entries and unknown keys, naming app.ui', () => {
  const bad = ['projects', '//x', '/a/../b', '/a?x=1', '/p/<id>', 'http://x/', '/a#b', '/a\\b', '/p/{id}', '/a/./b', '/%2e%2e/x', '/a%2Fb', '/a%5cb', '/' + 'a'.repeat(256), '', 5, null];
  for (const entry of bad) assert.ok(withUi({ entry }).errors.some((m) => m.includes('app.ui')), JSON.stringify(entry));
  assert.ok(withUi({ entry: '/', extra: 1 }).errors.some((m) => m.includes('app.ui') && m.includes('extra')));
  assert.ok(withUi('/').errors.some((m) => m.includes('app.ui')));
  assert.deepEqual(withUi({ entry: '/' + 'a'.repeat(255) }).errors, []);
});

test('validUiPath', () => {
  for (const p of ['/', '/projects', '/p/1', '/a-b_c.d', '/p/<id>']) assert.equal(validUiPath(p), true, p);
  for (const p of ['', 'x', '//', '/a//b', '/.', '/a/..', '/a?b', '/a#b', '/a\\b', '/%2E', '/%2F', '/%5C', '/javascript:x', '/a b', '/é', '/a\nb', '/' + 'a'.repeat(256), null, 5]) assert.equal(validUiPath(p), false, JSON.stringify(p));
});

test('evaluator keys: defaults, bounds, model name', () => {
  const c = parseConfig({}).config;
  assert.equal(c.verification.session_timeout_s.evaluator, 900);
  assert.equal(c.verification.max_turns.evaluator, 60);
  assert.equal(c.verification.model.evaluator, null);
  assert.equal(c.budgets.feature.verify_tokens, 2000000);
  const v = (k, role, x) => parseConfig({ verification: { [k]: { [role]: x } } });
  assert.deepEqual(v('session_timeout_s', 'evaluator', 60).errors, []);
  assert.deepEqual(v('session_timeout_s', 'evaluator', 7200).errors, []);
  assert.ok(v('session_timeout_s', 'evaluator', 59).errors.some((m) => m.includes('session_timeout_s.evaluator')));
  assert.ok(v('session_timeout_s', 'evaluator', 7201).errors.some((m) => m.includes('session_timeout_s.evaluator')));
  assert.deepEqual(v('max_turns', 'evaluator', 5).errors, []);
  assert.ok(v('max_turns', 'evaluator', 4).errors.some((m) => m.includes('max_turns.evaluator')));
  assert.deepEqual(v('model', 'evaluator', 'claude-sonnet-4-5').errors, []);
  assert.equal(v('model', 'evaluator', 'claude-sonnet-4-5').config.verification.model.evaluator, 'claude-sonnet-4-5');
  for (const bad of ['bad name', '', '-x', 5]) assert.ok(v('model', 'evaluator', bad).errors.some((m) => m.includes('model.evaluator')), String(bad));
});

test('budgets.feature.verify_tokens: 10000 to 1000000000', () => {
  const b = (x) => parseConfig({ budgets: { feature: { verify_tokens: x } } });
  assert.deepEqual(b(10000).errors, []);
  assert.deepEqual(b(1000000000).errors, []);
  assert.equal(b(5000000).config.budgets.feature.verify_tokens, 5000000);
  for (const x of [9999, 1000000001, 1.5, '5', null]) assert.ok(b(x).errors.some((m) => m.includes('budgets.feature.verify_tokens')), String(x));
});

test('app.ui is a factory key', () => assert.ok(FACTORY_KEYS.includes('app.ui')));

test('validUiPath length cap equals UI_LIMITS.pathChars', async () => {
  const { UI_LIMITS } = await import(path.join(LIB, 'evaluator.mjs'));
  assert.equal(validUiPath('/' + 'a'.repeat(UI_LIMITS.pathChars - 1)), true);
  assert.equal(validUiPath('/' + 'a'.repeat(UI_LIMITS.pathChars)), false);
});
