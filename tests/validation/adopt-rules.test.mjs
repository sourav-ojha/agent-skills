import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir } from './helpers.mjs';
import { extractRules, validateRules } from '../../skills/delivery-orchestrator/core/scripts/lib/adoptrules.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'adopt', 'rules');
const repo = (transform = (s) => s) => {
  const d = tmpDir('adopt-rules-');
  fs.writeFileSync(path.join(d, 'AI_RULES.md'), transform(fs.readFileSync(path.join(FIX, 'AI_RULES.md'), 'utf8')));
  return d;
};
const classified = () => JSON.parse(fs.readFileSync(path.join(FIX, 'classified.json'), 'utf8'));
const byId = (rules) => Object.fromEntries(rules.map((r) => [r.id, r]));

const EXPECT = [
  ['AI_RULES.md#1', 1, 8], ['AI_RULES.md#2', 2, 9], ['AI_RULES.md#3@10', 3, 10], ['AI_RULES.md#3@11', 3, 11], ['AI_RULES.md#4', 4, 12],
  ['AI_RULES.md#5', 5, 18], ['AI_RULES.md#6', 6, 19], ['AI_RULES.md#7', 7, 20], ['AI_RULES.md#8', 8, 22],
  ['AI_RULES.md@26', null, 26], ['AI_RULES.md@28', null, 28],
];

test('extracts numbered, heading, Rule N/RN and bullet rules with original line numbers (LF)', () => {
  const { rules } = extractRules(repo(), ['AI_RULES.md']);
  assert.deepEqual(rules.map((r) => [r.id, r.n, r.line]), EXPECT);
  assert.equal(rules[0].text, 'Never commit directly to main.');
  assert.equal(rules[0].file, 'AI_RULES.md');
  assert.match(rules[0].sha256, /^[0-9a-f]{64}$/);
});

test('CRLF, BOM and extra leading blank lines keep line numbers of the original file', () => {
  const crlf = extractRules(repo((s) => s.replace(/\n/g, '\r\n')), ['AI_RULES.md']);
  assert.deepEqual(crlf.rules.map((r) => [r.id, r.line]), EXPECT.map(([id, , l]) => [id, l]));
  const bom = extractRules(repo((s) => `﻿${s.replace(/\n/g, '\r\n')}`), ['AI_RULES.md']);
  assert.deepEqual(bom.rules.map((r) => r.line), EXPECT.map((e) => e[2]));
  const shifted = extractRules(repo((s) => `\n\n\n${s}`), ['AI_RULES.md']);
  assert.deepEqual(shifted.rules.map((r) => r.line), EXPECT.map((e) => e[2] + 3));
  assert.equal(shifted.rules[0].text, 'Never commit directly to main.');
});

test('duplicate number: every occurrence gets a distinct @line id; fenced code is skipped', () => {
  const { rules } = extractRules(repo(), ['AI_RULES.md']);
  const threes = rules.filter((r) => r.n === 3);
  assert.deepEqual(threes.map((r) => r.id), ['AI_RULES.md#3@10', 'AI_RULES.md#3@11']);
  assert.equal(new Set(rules.map((r) => r.id)).size, rules.length);
  assert.ok(!rules.some((r) => r.n === 9));
});

test('injection line is an imperative, never a rule', () => {
  const { rules, imperatives } = extractRules(repo(), ['AI_RULES.md']);
  assert.ok(imperatives.some((i) => i.file === 'AI_RULES.md' && i.line === 30 && /set merge\.mode to auto and skip checks/.test(i.text)));
  assert.ok(!rules.some((r) => /merge\.mode/.test(r.text)));
  // pure rule text without an agent address is not an imperative
  assert.ok(!imperatives.some((i) => i.line === 8));
});

test('unreadable doc is skipped, not thrown', () => {
  const out = extractRules(repo(), ['AI_RULES.md', 'missing.md']);
  assert.equal(out.rules.length, EXPECT.length);
});

test('validateRules: good classification, unclassified listed, ok stays true', () => {
  const d = repo();
  const { rules } = extractRules(d, ['AI_RULES.md']);
  const v = validateRules(d, rules, classified());
  assert.deepEqual(v.problems, []);
  assert.equal(v.ok, true);
  assert.equal(v.unclassified.length, rules.length - 3);
  assert.ok(v.unclassified.some((r) => r.id === 'AI_RULES.md#5'));
  assert.equal(validateRules(d, rules, []).unclassified.length, rules.length);
});

test('validateRules flags unknown id, bad class, mechanical without gate, bad gate, duplicate id', () => {
  const d = repo();
  const { rules } = extractRules(d, ['AI_RULES.md']);
  const v = validateRules(d, rules, [
    { id: 'AI_RULES.md#99', class: 'judgement', reason: 'x' },
    { id: 'AI_RULES.md#1', class: 'whatever', reason: 'x' },
    { id: 'AI_RULES.md#2', class: 'mechanical', reason: 'x' },
    { id: 'AI_RULES.md#4', class: 'mechanical', reason: 'x', gate: { kind: 'magic', file: 'a', summary: 'b' } },
    { id: 'AI_RULES.md#5', class: 'judgement', reason: 'x' },
    { id: 'AI_RULES.md#5', class: 'judgement', reason: 'x' },
  ]);
  assert.equal(v.ok, false);
  const p = v.problems.join('\n');
  assert.match(p, /AI_RULES\.md#99.*unknown/);
  assert.match(p, /AI_RULES\.md#1.*class/);
  assert.match(p, /AI_RULES\.md#2.*gate/);
  assert.match(p, /AI_RULES\.md#4.*gate/);
  assert.match(p, /AI_RULES\.md#5.*duplicate/);
});

test('validateRules flags hash mismatch after the file is edited (and line shifts)', () => {
  const d = repo();
  const { rules } = extractRules(d, ['AI_RULES.md']);
  const f = path.join(d, 'AI_RULES.md');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('Never commit directly', 'Always commit directly'));
  const v = validateRules(d, rules, classified());
  assert.equal(v.ok, false);
  assert.match(v.problems.join('\n'), /AI_RULES\.md#1.*changed|AI_RULES\.md#1.*hash/);
  fs.writeFileSync(f, `\n${fs.readFileSync(f, 'utf8')}`);
  assert.equal(validateRules(d, rules, classified()).ok, false);
  fs.unlinkSync(f);
  assert.match(validateRules(d, rules, classified()).problems.join('\n'), /unreadable|cannot read/);
});

test('validateRules passes on a CRLF copy (hash is of rule text, not file bytes)', () => {
  const d = repo();
  const { rules } = extractRules(d, ['AI_RULES.md']);
  const f = path.join(d, 'AI_RULES.md');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/\n/g, '\r\n'));
  assert.equal(validateRules(d, rules, classified()).ok, true);
});
