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

// Synthetic ids FEATURE-101.. : the bench's held-out ids (FEATURE-005..014, 019..032) are refused in a --set file.
const fid = (i) => `FEATURE-${i + 101}`;
function row(i, o = {}) {
  return {
    run: `r${i}`, feature: fid(i), project: PROJ,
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
    const tiny = put('set2.json', JSON.stringify({ fixture: ['FEATURE-101'] }));
    assert.equal(compare(rows(12), cand(), '--set', tiny).status, 2);
  });
  test('human output carries metadata only', () => {
    const r = run('compare', '--baseline', put('b.json', rows(12)), '--candidate', put('c.json', cand()));
    assert.equal(r.status, 0);
    assert.match(r.stdout, /reduction/);
    assert.doesNotMatch(r.stdout, new RegExp(PROJ));
  });
});

const STAMP_B = { 'delivery-orchestrator': { version: '2', sha: SHA_B } };
const cheap = (o = {}) => (i) => ({ skills: STAMP_B, tokens: 700_000, linked_tokens: 700_000, ...(typeof o === 'function' ? o(i) : o) });

describe('compare evaluates the paired merged features only (Ruling 14)', () => {
  test('dropping the 2 most expensive features with identical per-feature costs no longer passes', () => {
    const cost = (i) => (i < 5 ? 500_000 : 1_500_000);
    const base = rows(12, (i) => ({ tokens: cost(i), linked_tokens: cost(i) }));
    const candRows = rows(12, (i) => ({ skills: STAMP_B, tokens: cost(i), linked_tokens: cost(i) })).filter((_, i) => i !== 5 && i !== 6);
    const r = compare(base, candRows);
    assert.equal(r.status, 3, r.stderr + r.stdout);
    const j = JSON.parse(r.stdout);
    assert.equal(j.paired, 10); assert.equal(j.n_only_base, 2); assert.equal(j.n_only_cand, 0);
    assert.equal(j.median_base, j.median_cand); assert.equal(j.checks.reduction_at_least_25, false);
  });
  test('10 copies of one feature against 12 distinct features refuse', () => {
    const copies = Array.from({ length: 10 }, (_, i) => row(i, { feature: 'FEATURE-101', skills: STAMP_B, tokens: 700_000, linked_tokens: 700_000 }));
    const r = compare(rows(12), copies);
    assert.equal(r.status, 2); assert.match(r.stderr, /10/);
  });
  test('the same (run, feature) twice in a file is a copy: replaced, counted, not summed', () => {
    const base = [row(0, { verdict: 'fail' }), ...rows(12)];
    const j = JSON.parse(compare(base, cand()).stdout);
    assert.equal(j.n_base, 12); assert.equal(j.duplicates_replaced_base, 1); assert.equal(j.paired, 12);
    assert.equal(j.median_base, 1_000_000);
  });
  test('a full-cost first attempt plus a half-cost retry costs 1.5x, not 0.5x (reviewer repro F)', () => {
    const attempt = (tag, tokens) => rows(12, (i) => ({ run: `${tag}${i}`, skills: STAMP_B, tokens, linked_tokens: tokens }));
    const r = compare(rows(12), [...attempt('a', 1_000_000), ...attempt('b', 500_000)]);
    assert.equal(r.status, 3, r.stderr + r.stdout);
    const j = JSON.parse(r.stdout);
    assert.equal(j.median_cand, 1_500_000); assert.equal(j.checks.reduction_at_least_25, false);
    assert.equal(j.retried_features_cand, 12); assert.equal(j.retried_features_base, 0);
  });
  test('a failed first attempt then a cheap passing retry counts both (reviewer repro C)', () => {
    const first = rows(12, (i) => ({ run: `a${i}`, skills: STAMP_B, tokens: 1_000_000, linked_tokens: 1_000_000, verdict: 'fail' }));
    const retry = rows(12, (i) => ({ run: `b${i}`, skills: STAMP_B, tokens: 700_000, linked_tokens: 700_000 }));
    const r = compare(rows(12), [...first, ...retry]);
    assert.equal(r.status, 3, r.stderr + r.stdout);
    const j = JSON.parse(r.stdout);
    assert.equal(j.median_cand, 1_700_000); assert.equal(j.checks.reduction_at_least_25, false);
    assert.equal(j.n_cand, 12); assert.equal(j.paired, 12);
  });
  test('a feature counts as pass only when its last attempt passes', () => {
    const cand2 = rows(12, (i) => ({ run: `c${i}`, skills: STAMP_B, tokens: 300_000, linked_tokens: 300_000 }));
    const earlier = rows(2, (i) => ({ run: `z${i}`, skills: STAMP_B, tokens: 100_000, linked_tokens: 100_000 }));
    const failLast = rows(2, (i) => ({ run: `y${i}`, skills: STAMP_B, tokens: 100_000, linked_tokens: 100_000, verdict: 'fail' }));
    const j = JSON.parse(compare(rows(12), [...earlier, ...cand2.slice(0, 2).map((r) => ({ ...r, verdict: 'fail' })), ...cand2.slice(2)]).stdout);
    assert.equal(j.paired, 10);
    const k = JSON.parse(compare(rows(12), [...failLast, ...cand2]).stdout);
    assert.equal(k.paired, 12);
  });
  test('summary shows attempts and the retried-feature count with cumulative tokens', () => {
    const rs = [...rows(12), row(0, { run: 'again', tokens: 500_000, linked_tokens: 500_000 })];
    const j = JSON.parse(run('summary', '--in', put('att.json', rs), '--json').stdout);
    assert.equal(j.retried_features, 1); assert.equal(j.features[0].attempts, 2); assert.equal(j.features[0].tokens, 1_500_000);
    assert.match(run('summary', '--in', put('att.json', rs)).stdout, /retried features 1/);
  });
  test('features present on one side only are reported', () => {
    const shifted = Array.from({ length: 12 }, (_, i) => row(i + 2, { skills: STAMP_B, tokens: 700_000, linked_tokens: 700_000 }));
    const j = JSON.parse(compare(rows(12), shifted).stdout);
    assert.equal(j.paired, 10); assert.equal(j.n_only_base, 2); assert.equal(j.n_only_cand, 2);
  });
  test('failed candidate features are excluded from the median but counted in the pass rate', () => {
    const r = compare(rows(12), rows(12, (i) => ({ skills: STAMP_B, tokens: i < 2 ? 1 : 900_000, linked_tokens: i < 2 ? 1 : 900_000, verdict: i < 2 ? 'fail' : 'pass' })));
    assert.equal(r.status, 3);
    const j = JSON.parse(r.stdout);
    assert.equal(j.paired, 10); assert.equal(j.median_cand, 900_000);
    assert.ok(Math.abs(j.pass_rate_cand - 10 / 12) < 1e-9); assert.equal(j.checks.pass_within_5, false);
  });
  test('a failed baseline feature is not paired', () => {
    const base = rows(12, (i) => ({ verdict: i < 2 ? 'fail' : 'pass' }));
    const j = JSON.parse(compare(base, cand()).stdout);
    assert.equal(j.paired, 10);
  });
  test('6 of 12 candidate rows with zero tokens and null coverage refuse', () => {
    const r = compare(rows(12), rows(12, (i) => ({ skills: STAMP_B, tokens: i < 6 ? 0 : 700_000, linked_tokens: i < 6 ? 0 : 700_000, coverage: i < 6 ? null : 1 })));
    assert.equal(r.status, 2); assert.match(r.stderr, /tokens|coverage/);
  });
});

describe('boundaries', () => {
  test('median exactly 25% lower passes; 749999 passes; 750001 fails', () => {
    for (const [t, status] of [[750_000, 0], [749_999, 0], [750_001, 3]]) {
      const r = compare(rows(12), rows(12, cheap({ tokens: t, linked_tokens: t })));
      assert.equal(r.status, status, `${t}: ${r.stderr}${r.stdout}`);
      assert.equal(JSON.parse(r.stdout).checks.reduction_at_least_25, status === 0, String(t));
    }
  });
  test('exactly 5.0 points lower passes, 5.5 points lower fails', () => {
    const run200 = (fails) => compare(rows(200), rows(200, (i) => ({ skills: STAMP_B, tokens: 700_000, linked_tokens: 700_000, verdict: i < fails ? 'fail' : 'pass' })));
    const ok = run200(10); assert.equal(ok.status, 0, ok.stderr + ok.stdout); assert.equal(JSON.parse(ok.stdout).delta_points, -5);
    const no = run200(11); assert.equal(no.status, 3); assert.equal(JSON.parse(no.stdout).checks.pass_within_5, false);
  });
  test('coverage exactly 90% passes, 89.9% fails', () => {
    const cov = (linked) => compare(rows(12), rows(12, cheap({ tokens: 700_000, linked_tokens: linked, missing_tokens: 700_000 - linked })));
    const ok = cov(630_000); assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    const edge = cov(629_300); assert.equal(edge.status, 3, 'exactly 89.9%'); assert.equal(JSON.parse(edge.stdout).checks.attribution_rule_met, false);
    const no = cov(629_000); assert.equal(no.status, 3); assert.equal(JSON.parse(no.stdout).checks.attribution_rule_met, false);
  });
  test('exactly 10 paired features is accepted, 9 refuse', () => {
    const ten = compare(rows(10), rows(10, cheap()));
    assert.equal(ten.status, 0, ten.stderr + ten.stdout); assert.equal(JSON.parse(ten.stdout).checks.n_at_least_10, true);
    assert.equal(compare(rows(10), rows(9, cheap())).status, 2);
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
    assert.match(h.stdout, /coverage/); assert.match(h.stdout, /FEATURE-101/);
  });
  test('medians cover merged (pass) features only and say what is needed', () => {
    const rs = rows(12, (i) => ({ verdict: i < 2 ? 'fail' : 'pass', tokens: i < 2 ? 1 : 1_000_000 }));
    const j = JSON.parse(run('summary', '--in', put('p.json', rs), '--json').stdout);
    assert.equal(j.median, 1_000_000); assert.equal(j.n_pass, 10); assert.equal(j.n_not_pass, 2);
    const set = put('set8.json', JSON.stringify({ fixture: rs.slice(0, 8).map((r) => r.feature) }));
    const h = run('summary', '--in', put('p.json', rs), '--set', set);
    assert.match(h.stdout, /needs 10 merged features; have 6/);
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

// ---- Phase 4 Task 9: `routes` compares model routes on the same features (one skill stamp, different route strings) ----
describe('routes', () => {
  const RA = 'builder=claude-opus-5;author=default;evaluator=default';
  const RB = 'builder=claude-sonnet-5;author=default;evaluator=default';
  const RC = 'builder=claude-haiku-5;author=default;evaluator=default';
  const rr = (n, route, o = {}) => rows(n, (i) => ({ route, route_configured: true, ...(typeof o === 'function' ? o(i) : o) }));
  const routes = (files, ...more) => run('routes', ...files.flatMap((f, i) => ['--in', put(`route-${i}.json`, f)]), '--json', ...more);
  const ok = (r) => { assert.ok(r.status === 0 || r.status === 3, r.stderr + r.stdout); return JSON.parse(r.stdout); };
  const find = (j, route) => j.routes.find((x) => x.route === route);

  test('route B 30% cheaper and 3 points lower is picked; its numbers are over the shared features', () => {
    const a = rr(100, RA);
    const b = rr(100, RB, (i) => ({ tokens: 700_000, linked_tokens: 700_000, verdict: i < 3 ? 'fail' : 'pass' }));
    const r = routes([a, b]); assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.pick, RB); assert.equal(j.shared, 100); assert.equal(j.only_in_some, 0);
    assert.deepEqual([find(j, RA).n, find(j, RA).pass_rate, find(j, RA).median_tokens, find(j, RA).tokens_per_attempted], [100, 1, 1_000_000, 1_000_000]);
    assert.deepEqual([find(j, RB).n, find(j, RB).pass_rate, find(j, RB).median_tokens, find(j, RB).tokens_per_attempted], [100, 0.97, 700_000, 700_000]);
  });
  test('6 points lower is not picked', () => {
    const a = rr(100, RA);
    const b = rr(100, RB, (i) => ({ tokens: 700_000, linked_tokens: 700_000, verdict: i < 6 ? 'fail' : 'pass' }));
    assert.equal(ok(routes([a, b])).pick, RA);
  });
  test('exactly 5.0 points lower picks the cheaper route; 5.5 does not', () => {
    const cheap = (fails) => rr(200, RB, (i) => ({ tokens: 700_000, linked_tokens: 700_000, verdict: i < fails ? 'fail' : 'pass' }));
    assert.equal(ok(routes([rr(200, RA), cheap(10)])).pick, RB);
    assert.equal(ok(routes([rr(200, RA), cheap(11)])).pick, RA);
  });
  test('features run under only one route are excluded from both and counted', () => {
    const a = rr(12, RA);
    const b = [...rr(10, RB, { tokens: 500_000, linked_tokens: 500_000 }), ...rr(14, RB, { tokens: 1, linked_tokens: 1, verdict: 'fail' }).slice(10).map((x, i) => ({ ...x, feature: `ONLY-B-${i}` }))];
    const j = ok(routes([a, b]));
    assert.equal(j.shared, 10); assert.equal(j.only_in_some, 6);
    assert.equal(find(j, RA).n, 10); assert.equal(find(j, RB).n, 10);
    assert.equal(find(j, RB).pass_rate, 1);
    assert.equal(j.pick, RB);
  });
  test('9 shared features give pick null with a not-enough-features reason (exit 3)', () => {
    const r = routes([rr(12, RA), rr(9, RB, { tokens: 500_000, linked_tokens: 500_000 })]);
    assert.equal(r.status, 3);
    const j = JSON.parse(r.stdout);
    assert.equal(j.pick, null); assert.equal(j.shared, 9); assert.match(j.reason, /not enough features/);
    assert.equal(find(j, RA).n, 9);
  });
  test('a route that wins on the passing-only median by failing its expensive features is not picked', () => {
    const a = rr(100, RA);
    const b = rr(100, RB, (i) => (i < 5 ? { verdict: 'fail', tokens: 10_000_000, linked_tokens: 10_000_000 } : { tokens: 900_000, linked_tokens: 900_000 }));
    const j = ok(routes([a, b]));
    assert.ok(find(j, RB).median_tokens < find(j, RA).median_tokens, 'the conditional median looks cheaper');
    assert.ok(find(j, RB).tokens_per_attempted > find(j, RA).tokens_per_attempted);
    assert.equal(j.pick, RA);
  });
  test('a much cheaper route that is 6 points worse is not picked; equal cost and pass rate break to the smaller route string', () => {
    const j = ok(routes([rr(100, RA), rr(100, RB, (i) => ({ tokens: 100_000, linked_tokens: 100_000, verdict: i < 6 ? 'fail' : 'pass' })), rr(100, RC)]));
    assert.equal(j.pick, RC, 'RA and RC tie on pass rate and cost: the smaller route string wins; RB is 6 points worse');
  });
  test('retries are summed per feature and the last attempt decides the pass', () => {
    const a = rr(10, RA);
    const b = [...rr(10, RB, { tokens: 400_000, linked_tokens: 400_000 }), ...rr(10, RB, (i) => ({ run: `later${i}`, tokens: 300_000, linked_tokens: 300_000 }))];
    const j = ok(routes([a, b]));
    assert.equal(find(j, RB).median_tokens, 700_000); assert.equal(find(j, RB).tokens_per_attempted, 700_000);
    const c = [...rr(10, RB, { tokens: 400_000, linked_tokens: 400_000 }), ...rr(10, RB, (i) => ({ run: `later${i}`, tokens: 300_000, linked_tokens: 300_000, verdict: i === 0 ? 'fail' : 'pass' }))];
    assert.equal(find(ok(routes([a, c])), RB).pass_rate, 0.9);
  });
  test('equal route strings refuse', () => {
    const r = routes([rr(12, RA), rr(12, RA)]);
    assert.equal(r.status, 2); assert.match(r.stderr, /route/);
  });
  test('differing skill stamps refuse (same code, only config differs)', () => {
    const b = rr(12, RB, { skills: { 'delivery-orchestrator': { version: '1.1.0', sha: SHA_B } } });
    const r = routes([rr(12, RA), b]);
    assert.equal(r.status, 2); assert.match(r.stderr, /stamp/);
  });
  test('mixed projects refuse, within a file and across files', () => {
    const r = routes([rr(12, RA), rr(12, RB, { project: 'c'.repeat(12) })]);
    assert.equal(r.status, 2); assert.match(r.stderr, /project/);
    const w = routes([rr(12, RA), rr(12, RB, (i) => ({ project: i === 0 ? 'b'.repeat(12) : PROJ }))]);
    assert.equal(w.status, 2); assert.match(w.stderr, /project/);
  });
  test('a zero-token or null-coverage shared row refuses', () => {
    const z = routes([rr(12, RA), rr(12, RB, (i) => (i === 0 ? { tokens: 0, linked_tokens: 0 } : {}))]);
    assert.equal(z.status, 2); assert.match(z.stderr, /tokens|coverage/);
    const n = routes([rr(12, RA), rr(12, RB, (i) => (i === 1 ? { coverage: null } : {}))]);
    assert.equal(n.status, 2);
  });
  test('a missing, malformed or mixed route inside a file refuses', () => {
    assert.equal(routes([rr(12, RA), rows(12)]).status, 2);
    assert.equal(routes([rr(12, RA), rr(12, '../../etc/passwd;builder=x')]).status, 2);
    assert.equal(routes([rr(12, RA), rr(12, RB, (i) => ({ route: i === 0 ? RC : RB }))]).status, 2);
  });
  test('routes refuses a file with a row whose route is derived from sessions (no route_configured)', () => {
    const legacy = rows(12, { route: RB });
    const r = routes([rr(12, RA), legacy]);
    assert.equal(r.status, 2); assert.match(r.stderr, /configured/); assert.equal(r.stderr.trim().split('\n').length, 1);
    assert.equal(routes([rr(12, RA), rows(12, (i) => ({ route: RB, route_configured: i !== 3 }))]).status, 2, 'one derived row is enough');
    assert.equal(routes([rr(12, RA), rows(12, { route: RB, route_configured: 'yes' })]).status, 2, 'only the boolean true counts');
  });
  test('one file, or an unknown option, refuses with exit 2', () => {
    assert.equal(routes([rr(12, RA)]).status, 2);
    assert.equal(run('routes', '--in').status, 2);
    assert.equal(run('routes', '--baseline', 'x').status, 2);
  });
  test('malformed or hostile JSON exits 2 without a stack trace', () => {
    const good = put('good-route.json', rr(12, RA));
    for (const [name, body] of [['nothing', ''], ['junk', '{{{'], ['str', '"x"'], ['proto', '{"rows":[{"__proto__":{"route":"x"},"tokens":1}]}'], ['rowstr', '{"rows":["x"]}'], ['norows', '{"rows":{"length":3}}']]) {
      const r = run('routes', '--in', good, '--in', put(`hostile-${name}.json`, body));
      assert.equal(r.status, 2, name);
      assert.doesNotMatch(r.stderr + r.stdout, /at .*\.mjs:\d+|node:internal/, name);
    }
    const r = run('routes', '--in', good, '--in', path.join(TMP, 'does-not-exist.json'));
    assert.equal(r.status, 2);
  });
  test('human output is metadata only: routes, counts, tokens, the pick', () => {
    const r = run('routes', '--in', put('h1.json', rr(12, RA)), '--in', put('h2.json', rr(12, RB, { tokens: 700_000, linked_tokens: 700_000 })));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /PICK/); assert.ok(r.stdout.includes(RB));
    assert.ok(!r.stdout.includes(PROJ) && !r.stdout.includes(SHA_A) && !r.stdout.includes(TMP));
  });
  test('--set restricts the shared features', () => {
    const set = put('set.json', { fixture: Array.from({ length: 10 }, (_, i) => fid(i)) }, false);
    const j = ok(routes([rr(12, RA), rr(12, RB, { tokens: 700_000, linked_tokens: 700_000 })], '--set', set));
    assert.equal(j.shared, 10);
  });
  test('equal cost within the window: the higher pass rate wins even against a smaller route string', () => {
    // RC sorts before RA, equal total tokens, but RA passes more
    const j = ok(routes([rr(100, RA), rr(100, RC, (i) => ({ verdict: i < 3 ? 'fail' : 'pass' }))]));
    assert.equal(find(j, RC).tokens_per_attempted, find(j, RA).tokens_per_attempted);
    assert.equal(j.pick, RA);
  });
  test('--set: a route that lacks set features gives no pick, with per-route absent counts', () => {
    const ids = Array.from({ length: 20 }, (_, i) => fid(i));
    const set = put('set20.json', { fixture: ids }, false);
    const a = rows(20, (i) => ({ route: RA, route_configured: true, tokens: i < 10 ? 5_000_000 : 1_000_000, linked_tokens: i < 10 ? 5_000_000 : 1_000_000 }));
    const b = rows(10, () => ({ route: RB, route_configured: true, tokens: 1_000_000, linked_tokens: 1_000_000 })).map((x, i) => ({ ...x, feature: ids[10 + i] }));
    const r = routes([a, b], '--set', set);
    assert.equal(r.status, 3);
    const j = JSON.parse(r.stdout);
    assert.equal(j.pick, null); assert.match(j.reason, /not all set features attempted under every route/);
    assert.equal(find(j, RA).absent, 0); assert.equal(find(j, RB).absent, 10);
    assert.equal(j.shared, 10);
    const full = routes([a, rows(20, () => ({ route: RB, route_configured: true }))], '--set', set);
    assert.equal(JSON.parse(full.stdout).pick !== null, true);
    assert.equal(find(JSON.parse(full.stdout), RB).absent, 0);
  });
  test('no pick when every route fails every shared feature', () => {
    const r = routes([rr(12, RA, { verdict: 'fail' }), rr(12, RB, { verdict: 'fail', tokens: 10, linked_tokens: 10 })]);
    assert.equal(r.status, 3);
    const j = JSON.parse(r.stdout); assert.equal(j.pick, null); assert.match(j.reason, /no route passed any shared feature/);
  });
  test('rows without a feature id are counted as dropped_rows, never compared', () => {
    const named = rr(12, RA); const unnamed = rr(3, RA).map((x) => ({ ...x, feature: null, run: `u${x.run}` }));
    const j = ok(routes([[...named, ...unnamed], rr(12, RB, { tokens: 500_000, linked_tokens: 500_000 })]));
    assert.equal(j.dropped_rows, 3); assert.equal(j.shared, 12);
    assert.equal(ok(routes([rr(12, RA), rr(12, RB)])).dropped_rows, 0);
  });
});

describe('compare refuses a file that carries several CONFIGURED routes', () => {
  const RA = 'builder=claude-opus-5;author=default;evaluator=default';
  const RB = 'builder=claude-sonnet-5;author=default;evaluator=default';
  const cfg = (route, o = {}) => ({ route, route_configured: true, ...o });
  test('twelve features recorded under two configured routes at one stamp are not summed as retries: exit 2, one line', () => {
    const c = [...cand(cfg(RA)), ...cand((i) => cfg(RB, { run: `later${i}`, tokens: 500_000, linked_tokens: 500_000 }))];
    const r = compare(rows(12), c);
    assert.equal(r.status, 2, r.stdout); assert.equal(r.stderr.trim().split('\n').length, 1); assert.match(r.stderr, /route/);
    const b = compare([...rows(12, cfg(RA)), ...rows(12, (i) => cfg(RB, { run: `x${i}` }))], cand());
    assert.equal(b.status, 2); assert.match(b.stderr, /baseline.*route/);
  });
  test('one configured route per file compares; the two files may differ', () => {
    assert.equal(compare(rows(12, cfg(RA)), cand(cfg(RB))).status, 0);
    assert.equal(compare(rows(12), cand()).status, 0, 'no route at all');
  });
  test('a legacy baseline whose derived route differs between api-only and ui features compares (the README --skills cut)', () => {
    const DERIVED_API = 'builder=claude-opus-5;author=default;evaluator=default';
    const DERIVED_UI = 'builder=claude-opus-5;author=default;evaluator=claude-opus-5';
    const legacy = rows(12, (i) => ({ route: i < 4 ? DERIVED_API : DERIVED_UI, route_configured: false }));
    const r = compare(legacy, cand(cfg(RB)));
    assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout).paired, 12);
    const noFlag = compare(rows(12, (i) => ({ route: i < 4 ? DERIVED_API : DERIVED_UI })), cand());
    assert.equal(noFlag.status, 0, noFlag.stderr);
  });
  test('configured plus legacy rows at one stamp in one file are refused (fix wave C1: they would be summed as retries)', () => {
    const mixOne = rows(12, (i) => (i < 6 ? cfg(RA) : { route: 'builder=x;author=default;evaluator=default', route_configured: false }));
    const r = compare(mixOne, cand());
    assert.equal(r.status, 2); assert.match(r.stderr, /baseline.*route_configured/);
    const c = compare(rows(12), cand((i) => (i < 6 ? cfg(RB) : { route_configured: false })));
    assert.equal(c.status, 2); assert.match(c.stderr, /candidate.*route_configured/);
    // a retry of one feature recorded once without and once with models: the same mix inside one feature
    const retry = [...rows(12, cfg(RA)), row(0, { run: 'again', route: 'builder=x;author=default;evaluator=default', route_configured: false })];
    assert.equal(compare(retry, cand()).status, 2);
    const mixTwo = rows(12, (i) => (i < 4 ? cfg(RA) : i < 8 ? cfg(RB) : { route: 'builder=x;author=default;evaluator=default', route_configured: false }));
    assert.equal(compare(mixTwo, cand()).status, 2);
  });
  test('summary refuses the same mix; an all-legacy or all-configured file passes summary', () => {
    const mix = rows(12, (i) => (i < 6 ? cfg(RA) : { route_configured: false }));
    const r = run('summary', '--in', put('mix.json', mix));
    assert.equal(r.status, 2); assert.match(r.stderr, /route_configured/); assert.equal(r.stderr.trim().split('\n').length, 1);
    assert.equal(run('summary', '--in', put('leg.json', rows(12, { route_configured: false }))).status, 0);
    assert.equal(run('summary', '--in', put('cfg.json', rows(12, cfg(RA)))).status, 0);
  });
});

describe('summary refuses more than one delivery-orchestrator stamp (fix wave C1)', () => {
  test('two stamps in one file: exit 2, one line, nothing summed', () => {
    const two = [...rows(6), ...rows(6, (i) => ({ run: `c${i}`, skills: STAMP_B }))];
    const r = run('summary', '--in', put('two.json', two), '--json');
    assert.equal(r.status, 2); assert.match(r.stderr, /stamp/); assert.equal(r.stdout, '');
    assert.equal(r.stderr.trim().split('\n').length, 1);
  });
  test('a row without a stamp refuses; one stamp passes', () => {
    assert.equal(run('summary', '--in', put('nost.json', rows(4, (i) => (i ? {} : { skills: {} })))).status, 2);
    assert.equal(run('summary', '--in', put('one.json', rows(4))).status, 0);
  });
});

// Fix wave C2 (Ruling a): the cost set spans two bench repositories (app/: 001-004, 033, 034; ui-app/: 015-018). One file per project,
// several files per side, pooled by (project, feature); the same set of projects on both sides.
describe('several files per side, one project each (fix wave C2)', () => {
  const P_API = 'e'.repeat(12); const P_UI = 'f'.repeat(12);
  const API = ['FEATURE-001', 'FEATURE-002', 'FEATURE-003', 'FEATURE-004', 'FEATURE-033', 'FEATURE-034'];
  const UI = ['FEATURE-015', 'FEATURE-016', 'FEATURE-017', 'FEATURE-018'];
  const SET = path.join(REPO, 'bench', 'factory', 'cost-set.json');
  const side = (project, ids, o = {}) => ids.map((feature, i) => row(i, { project, feature, run: `run-${i}`, ...(typeof o === 'function' ? o(i) : o) }));
  const B = { skills: STAMP_B, tokens: 700_000, linked_tokens: 700_000 };
  const cmp = (bs, cs, ...more) => run('compare', ...bs.flatMap((x, i) => ['--baseline', put(`pb${i}.json`, x)]), ...cs.flatMap((x, i) => ['--candidate', put(`pc${i}.json`, x)]), '--json', ...more);
  test('6 API + 4 UI features pool to 10 paired features and compare (exit 0), with per-project lines', () => {
    const r = cmp([side(P_API, API), side(P_UI, UI)], [side(P_UI, UI, B), side(P_API, API, B)], '--set', SET);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const j = JSON.parse(r.stdout);
    assert.equal(j.paired, 10); assert.equal(j.projects, 2);
    assert.deepEqual(j.per_project.map((p) => p.paired), [6, 4]);
    assert.ok(Math.abs(j.reduction - 0.3) < 1e-9);
    const h = run('compare', '--baseline', put('pb0.json', side(P_API, API)), '--baseline', put('pb1.json', side(P_UI, UI)), '--candidate', put('pc0.json', side(P_API, API, B)), '--candidate', put('pc1.json', side(P_UI, UI, B)));
    assert.equal(h.status, 0); assert.match(h.stdout, /pooled over 2 projects/); assert.match(h.stdout, /project 2: 4 paired/);
    assert.ok(!h.stdout.includes(P_API) && !h.stdout.includes(P_UI), 'no project hash printed');
    // each file alone is below 10 and refuses
    assert.equal(cmp([side(P_API, API)], [side(P_API, API, B)]).status, 2);
  });
  test('a candidate missing one project refuses (exit 2)', () => {
    const r = cmp([side(P_API, API), side(P_UI, UI)], [side(P_API, API, B)]);
    assert.equal(r.status, 2); assert.match(r.stderr, /project/);
    const r2 = cmp([side(P_API, API)], [side(P_API, API, B), side(P_UI, UI, B)]);
    assert.equal(r2.status, 2); assert.match(r2.stderr, /project/);
  });
  test('the same feature id in two projects is two features, never conflated (pairing, attempts, verdict)', () => {
    const ids = Array.from({ length: 6 }, (_, i) => `FEATURE-${String(i + 101)}`);
    // same feature ids and same run ids in both repositories; the UI candidate fails FEATURE-101
    const r = cmp([side(P_API, ids), side(P_UI, ids, { tokens: 2_000_000, linked_tokens: 2_000_000 })],
      [side(P_API, ids, B), side(P_UI, ids, (i) => ({ ...B, tokens: 1_400_000, linked_tokens: 1_400_000, verdict: i === 0 ? 'fail' : 'pass' }))]);
    assert.equal(r.status, 3, r.stderr + r.stdout);
    const j = JSON.parse(r.stdout);
    assert.equal(j.n_base, 12); assert.equal(j.n_cand, 12); assert.equal(j.paired, 11);
    assert.equal(j.checks.pass_within_5, false, 'the UI FEATURE-101 failure is not hidden by the API FEATURE-101 pass');
    assert.ok(Math.abs(j.pass_rate_cand - 11 / 12) < 1e-9);
    assert.deepEqual(j.per_project.map((p) => [p.paired, p.median_base, p.median_cand]), [[6, 1_000_000, 700_000], [5, 2_000_000, 1_400_000]]);
    assert.equal(j.retried_features_base, 0, 'a shared run id across projects is not a copy or a retry');
    const s = JSON.parse(run('summary', '--in', put('s1.json', side(P_API, ids)), '--in', put('s2.json', side(P_UI, ids)), '--json').stdout);
    assert.equal(s.n, 12); assert.equal(s.projects, 2); assert.equal(s.duplicates_replaced, 0);
  });
  test('a project file given twice on one side refuses (exit 2), as does a file holding two projects', () => {
    const a = put('dup.json', side(P_API, API));
    const r = run('compare', '--baseline', a, '--baseline', a, '--candidate', put('dc.json', side(P_API, API, B)), '--json');
    assert.equal(r.status, 2); assert.match(r.stderr, /same project/);
    assert.equal(run('summary', '--in', a, '--in', put('dup2.json', side(P_API, UI))).status, 2, 'two cuts of one project');
    assert.equal(cmp([[...side(P_API, API), ...side(P_UI, UI)]], [side(P_API, API, B), side(P_UI, UI, B)]).status, 2, 'mixed hashes in one file');
  });
  test('the stamp rule and the 10-feature rule apply to the pooled side', () => {
    const r = cmp([side(P_API, API), side(P_UI, UI, { skills: { 'delivery-orchestrator': { version: '9', sha: 'cccccccccccc' } } })], [side(P_API, API, B), side(P_UI, UI, B)]);
    assert.equal(r.status, 2); assert.match(r.stderr, /stamp/);
    const nine = cmp([side(P_API, API), side(P_UI, UI.slice(0, 3))], [side(P_API, API, B), side(P_UI, UI.slice(0, 3), B)]);
    assert.equal(nine.status, 2); assert.match(nine.stderr, /10/);
  });
  test('routes pools files of one route string, one per project, and needs the same projects under every route', () => {
    const RA = 'builder=claude-opus-5;author=default;evaluator=default';
    const RB = 'builder=claude-sonnet-5;author=default;evaluator=default';
    const rt = (p, ids, route, o = {}) => side(p, ids, { route, route_configured: true, ...o });
    const files = [rt(P_API, API, RA), rt(P_UI, UI, RA), rt(P_API, API, RB, { tokens: 500_000, linked_tokens: 500_000 }), rt(P_UI, UI, RB, { tokens: 500_000, linked_tokens: 500_000 })];
    const r = run('routes', ...files.flatMap((x, i) => ['--in', put(`rt${i}.json`, x)]), '--set', SET, '--json');
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout); assert.equal(j.shared, 10); assert.equal(j.pick, RB);
    assert.ok(j.routes.every((x) => x.absent === 0));
    const miss = run('routes', ...files.slice(0, 3).flatMap((x, i) => ['--in', put(`rm${i}.json`, x)]));
    assert.equal(miss.status, 2); assert.match(miss.stderr, /project/);
  });
});

// Fix wave I2: a cost set never names a sealed held-out feature (the api, ui and infra held-out ids of cases*/cases.json).
describe('--set refuses held-out ids', () => {
  test('a set naming FEATURE-005, FEATURE-019 or FEATURE-029 is refused for summary and compare (exit 2, one line)', () => {
    for (const id of ['FEATURE-005', 'FEATURE-014', 'FEATURE-019', 'FEATURE-029']) {
      const set = put(`held-${id}.json`, { fixture: [fid(0), id] }, false);
      const s = run('summary', '--in', put('ho.json', rows(12)), '--set', set);
      assert.equal(s.status, 2, id); assert.match(s.stderr, /held-out/); assert.equal(s.stderr.trim().split('\n').length, 1);
      assert.match(s.stderr, new RegExp(id));
      assert.equal(compare(rows(12), cand(), '--set', set).status, 2);
    }
  });
  test('the shipped cost-set.json passes the held-out check', () => {
    const r = run('summary', '--in', put('ok.json', rows(3)), '--set', path.join(REPO, 'bench', 'factory', 'cost-set.json'));
    assert.equal(r.status, 0, r.stderr);
  });
});

// Fix wave T3 minor: the last attempt of a feature is decided by the si row's ts_end (then file order; rows without one sort first),
// so a reordered or hand-concatenated file cannot flip a verdict.
describe('attempt order comes from ts_end, not file order', () => {
  const at = (h) => `2026-12-11T${String(h).padStart(2, '0')}:00:00.000Z`;
  const base = () => rows(12, (i) => ({ ts_end: at(1) }));
  const attempts = (first, second) => cand((i) => (i === 0 ? first : {})).concat([row(0, { ...second, skills: STAMP_B, tokens: 300_000, linked_tokens: 300_000 })]);
  test('a failed earlier attempt listed after the passing later one does not flip the feature to fail', () => {
    const failEarly = { run: 'early', verdict: 'fail', ts_end: at(9) }; const passLate = { run: 'late', verdict: 'pass', ts_end: at(10) };
    for (const c of [attempts(passLate, failEarly), attempts(failEarly, passLate)]) {
      const j = JSON.parse(compare(base(), c).stdout);
      assert.equal(j.pass_rate_cand, 1, 'the later attempt (by ts_end) passed');
      assert.equal(j.retried_features_cand, 1);
    }
    const s1 = JSON.parse(run('summary', '--in', put('o1.json', attempts(passLate, failEarly)), '--json').stdout);
    const s2 = JSON.parse(run('summary', '--in', put('o2.json', attempts(failEarly, passLate)), '--json').stdout);
    assert.deepEqual(s1.features.find((f) => f.feature === fid(0)), s2.features.find((f) => f.feature === fid(0)));
    assert.equal(s1.features.find((f) => f.feature === fid(0)).verdict, 'pass');
  });
  test('a row without a valid ts_end sorts before the rows that have one; equal times keep file order', () => {
    const j = JSON.parse(compare(base(), attempts({ run: 'a', verdict: 'pass', ts_end: at(10) }, { run: 'b', verdict: 'fail', ts_end: 'yesterday' })).stdout);
    assert.equal(j.pass_rate_cand, 1, 'the undated fail sorts first');
    const k = JSON.parse(compare(base(), attempts({ run: 'a', verdict: 'pass', ts_end: at(10) }, { run: 'b', verdict: 'fail', ts_end: at(10) })).stdout);
    assert.ok(k.pass_rate_cand < 1, 'equal times: file order, the fail is last');
  });
});
