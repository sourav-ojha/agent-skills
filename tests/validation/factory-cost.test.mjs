// Phase 4 Task 3: bench/factory/cost.mjs summarises and compares `si runs-factory --json` output (metadata only, never a model run).
// Exit codes: 0 every check holds, 3 ran but a check failed, 2 refusal (mixed projects, equal or missing delivery-orchestrator stamps,
// fewer than 10 rows, malformed input).
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO } from './helpers.mjs';

const COST = path.join(REPO, 'bench', 'factory', 'cost.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-cost-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const PROJ = 'a'.repeat(12);
const SHA_A = '0123456789ab';
const SHA_B = 'ba9876543210';

function row(i, o = {}) {
  return {
    run: `r${i}`, feature: `FEATURE-${String(i + 1).padStart(3, '0')}`, project: PROJ,
    skills: { 'delivery-orchestrator': { version: '1.0.0', sha: SHA_A } },
    criteria_count: 4, verdict: 'pass', outcome: 'merged', tokens: 1_000_000, cache_read: 0,
    stages: {}, fix_split: {}, by_role_group: {}, linked_tokens: 1_000_000, unlinked_tokens: 0, missing_tokens: 0,
    missing_ids: 0, shared_ids: 0, short_ids: 0, coverage: 1, ...o,
  };
}
const rows = (n, o = {}) => Array.from({ length: n }, (_, i) => row(i, typeof o === 'function' ? o(i) : o));
const summaryOf = (rs) => ({ role_group: [], stage: [], coverage: { features: rs.length, at_least_90: rs.length, overall: 1, rule_met: rs.length >= 10 } });
function put(name, rs, wrap = true) {
  const p = path.join(TMP, name);
  fs.writeFileSync(p, typeof rs === 'string' ? rs : JSON.stringify(wrap ? { rows: rs, summary: summaryOf(rs) } : rs));
  return p;
}
const run = (...args) => spawnSync(process.execPath, [COST, ...args], { encoding: 'utf8' });
const cand = (o = {}) => rows(12, (i) => ({ skills: { 'delivery-orchestrator': { version: '1.1.0', sha: SHA_B } }, tokens: 700_000, linked_tokens: 700_000, ...(typeof o === 'function' ? o(i) : o) }));
function compare(b, c, ...more) {
  return run('compare', '--baseline', put('b.json', b), '--candidate', put('c.json', c), '--json', ...more);
}

describe('compare', () => {
  test('12 rows at 1.0M against 12 at 0.7M with equal pass rates pass every check', () => {
    const r = compare(rows(12), cand());
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const j = JSON.parse(r.stdout);
    assert.equal(j.n_base, 12); assert.equal(j.n_cand, 12); assert.equal(j.paired, 12);
    assert.equal(j.median_base, 1_000_000); assert.equal(j.median_cand, 700_000);
    assert.ok(Math.abs(j.reduction - 0.3) < 1e-9);
    assert.ok(Math.abs(j.per_criterion.reduction - 0.3) < 1e-9);
    assert.equal(j.delta_points, 0);
    assert.deepEqual(j.checks, { n_at_least_10: true, reduction_at_least_25: true, pass_within_5: true, attribution_rule_met: true, stamps_differ: true });
  });
  test('0.8M fails reduction_at_least_25 with exit 3', () => {
    const r = compare(rows(12), cand({ tokens: 800_000, linked_tokens: 800_000 }));
    assert.equal(r.status, 3);
    const j = JSON.parse(r.stdout);
    assert.equal(j.checks.reduction_at_least_25, false);
    assert.equal(j.checks.pass_within_5, true);
  });
  test('a candidate pass rate 6 points lower fails pass_within_5; 5 points lower holds', () => {
    const base = rows(100);
    const six = compare(base, rows(100, (i) => ({ skills: { 'delivery-orchestrator': { version: '1', sha: SHA_B } }, tokens: 700_000, linked_tokens: 700_000, verdict: i < 6 ? 'fail' : 'pass' })));
    assert.equal(six.status, 3);
    const js = JSON.parse(six.stdout);
    assert.equal(js.checks.pass_within_5, false); assert.equal(js.delta_points, -6);
    const five = compare(base, rows(100, (i) => ({ skills: { 'delivery-orchestrator': { version: '1', sha: SHA_B } }, tokens: 700_000, linked_tokens: 700_000, verdict: i < 5 ? 'fail' : 'pass' })));
    assert.equal(JSON.parse(five.stdout).checks.pass_within_5, true);
  });
  test('attribution rule not met in either file fails that check (exit 3)', () => {
    const r = compare(rows(12), cand({ coverage: 0.5, linked_tokens: 350_000, missing_tokens: 350_000 }));
    assert.equal(r.status, 3);
    assert.equal(JSON.parse(r.stdout).checks.attribution_rule_met, false);
  });
  test('mixed project hashes refuse with exit 2', () => {
    const r = compare(rows(12, (i) => ({ project: i === 0 ? 'b'.repeat(12) : PROJ })), cand());
    assert.equal(r.status, 2); assert.match(r.stderr, /project/);
    const r2 = compare(rows(12), cand({ project: 'c'.repeat(12) }));
    assert.equal(r2.status, 2); assert.match(r2.stderr, /project/);
  });
  test('identical delivery-orchestrator stamps refuse; a missing stamp refuses', () => {
    const same = compare(rows(12), rows(12, { tokens: 700_000, linked_tokens: 700_000 }));
    assert.equal(same.status, 2); assert.match(same.stderr, /stamp/);
    const none = compare(rows(12), cand({ skills: {} }));
    assert.equal(none.status, 2); assert.match(none.stderr, /stamp/);
    const mixed = compare(rows(12, (i) => ({ skills: { 'delivery-orchestrator': { version: '1', sha: i ? SHA_A : SHA_B } } })), cand({ skills: { 'delivery-orchestrator': { version: '2', sha: 'ffffffffffff' } } }));
    assert.equal(mixed.status, 2); assert.match(mixed.stderr, /stamp/);
  });
  test('fewer than 10 rows refuse', () => {
    const r = compare(rows(9), cand());
    assert.equal(r.status, 2); assert.match(r.stderr, /10/);
    const r2 = compare(rows(12), cand().slice(0, 9));
    assert.equal(r2.status, 2);
  });
  test('tokens per criterion uses criteria_count and skips null rows, reporting the count', () => {
    const base = rows(12, (i) => ({ criteria_count: i < 2 ? null : 5 }));
    const c = cand((i) => ({ criteria_count: i < 2 ? null : 5 }));
    const j = JSON.parse(compare(base, c).stdout);
    assert.equal(j.per_criterion.base, 200_000);
    assert.equal(j.per_criterion.cand, 140_000);
    assert.equal(j.per_criterion.skipped_base, 2); assert.equal(j.per_criterion.skipped_cand, 2);
  });
  test('--set restricts rows to the listed features', () => {
    const set = put('set.json', JSON.stringify({ note: 'x', fixture: rows(12).slice(0, 11).map((r) => r.feature) }));
    const r = compare(rows(12), cand(), '--set', set);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).n_base, 11);
    const tiny = put('set2.json', JSON.stringify({ fixture: ['FEATURE-001'] }));
    assert.equal(compare(rows(12), cand(), '--set', tiny).status, 2);
  });
  test('human output carries metadata only', () => {
    const r = run('compare', '--baseline', put('b.json', rows(12)), '--candidate', put('c.json', cand()));
    assert.equal(r.status, 0);
    assert.match(r.stdout, /reduction/);
    assert.doesNotMatch(r.stdout, new RegExp(PROJ));
  });
});

describe('summary', () => {
  test('per feature tokens, tokens per criterion, verdict, median, p90 and the coverage line', () => {
    const rs = rows(12, (i) => ({ tokens: 1_000_000 + i * 100_000, criteria_count: i === 3 ? null : 4 }));
    const r = run('summary', '--in', put('s.json', rs), '--json');
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.features.length, 12);
    assert.equal(j.features[0].tokens_per_criterion, 250_000);
    assert.equal(j.features[3].tokens_per_criterion, null);
    assert.equal(j.skipped_no_criteria, 1);
    assert.equal(j.median, 1_550_000); assert.equal(j.p90, 2_000_000);
    assert.equal(j.coverage.rule_met, true);
    const h = run('summary', '--in', put('s.json', rs));
    assert.match(h.stdout, /coverage/); assert.match(h.stdout, /FEATURE-001/);
  });
  test('accepts a bare array of rows', () => {
    assert.equal(run('summary', '--in', put('arr.json', rows(3), false)).status, 0);
  });
  test('more than one project hash refuses', () => {
    const r = run('summary', '--in', put('m.json', rows(4, (i) => ({ project: i ? PROJ : 'd'.repeat(12) }))));
    assert.equal(r.status, 2); assert.match(r.stderr, /never pooled/);
  });
});

describe('untrusted input never produces a stack trace', () => {
  const bad = {
    'not json': '{nope',
    empty: '',
    'wrong top level': '42',
    'null': 'null',
    'rows not array': '{"rows":{"a":1}}',
    'row not object': '{"rows":[1,"x",null]}',
    'tokens string': JSON.stringify({ rows: rows(12, { tokens: '1e6' }) }),
    'tokens negative': JSON.stringify({ rows: rows(12, { tokens: -5 }) }),
    'tokens huge': JSON.stringify({ rows: rows(12, { tokens: 1e400 }) }),
    'skills array': JSON.stringify({ rows: rows(12, { skills: [] }) }),
    'proto keys': '{"rows":[{"__proto__":{"tokens":1},"project":"aaaaaaaaaaaa","tokens":5}],"__proto__":{"rows":[]},"constructor":{"prototype":{}}}',
    'project not hash': JSON.stringify({ rows: rows(12, { project: { __proto__: 1 } }) }),
    'feature object': JSON.stringify({ rows: rows(12, { feature: { a: 1 } }) }),
  };
  for (const [name, text] of Object.entries(bad)) {
    test(name, () => {
      for (const args of [['summary', '--in', put('bad.json', text)], ['compare', '--baseline', put('bad.json', text), '--candidate', put('c.json', cand())]]) {
        const r = run(...args);
        assert.ok([2, 0, 3].includes(r.status), `${name}: status ${r.status}`);
        assert.doesNotMatch(r.stderr, /\n\s+at /, `${name}: stack trace`);
        assert.doesNotMatch(r.stderr, /TypeError|SyntaxError: Unexpected/);
      }
    });
  }
  test('the clearly malformed ones exit 2', () => {
    for (const k of ['not json', 'empty', 'wrong top level', 'null', 'rows not array', 'row not object', 'tokens string', 'tokens negative', 'tokens huge', 'skills array', 'project not hash']) {
      assert.equal(run('summary', '--in', put('bad.json', bad[k])).status, 2, k);
    }
  });
  test('a missing file, a directory, an oversized file and bad arguments exit 2', () => {
    assert.equal(run('summary', '--in', path.join(TMP, 'nope.json')).status, 2);
    assert.equal(run('summary', '--in', TMP).status, 2);
    const big = path.join(TMP, 'big.json'); fs.writeFileSync(big, ' '.repeat(70 * 1024 * 1024));
    assert.equal(run('summary', '--in', big).status, 2);
    fs.rmSync(big);
    for (const a of [[], ['bogus'], ['summary'], ['summary', '--in'], ['compare', '--baseline', 'x'], ['summary', '--in', 'x', '--what'], ['--help']]) {
      const r = run(...a); assert.equal(r.status, 2, a.join(' ')); assert.doesNotMatch(r.stderr, /\n\s+at /);
    }
  });
});
