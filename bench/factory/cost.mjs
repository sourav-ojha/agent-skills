#!/usr/bin/env node
// Phase 4 cost summary and comparison for factory runs (docs/factory/specs/phase-4-efficiency.md, exit criterion 2).
// Zero dependencies. Reads the JSON that `si runs-factory --json` prints ({rows, summary}, or a bare array of rows); never starts a
// model session and prints metadata only (feature ids, counts, token numbers: no transcript text, no project hash, no paths).
//
//   node bench/factory/cost.mjs summary --in si.json [--set cost-set.json] [--json]
//   node bench/factory/cost.mjs compare --baseline A.json --candidate B.json [--set cost-set.json] [--json]
//
// Exit codes: 0 every check holds, 3 the comparison ran but a check failed, 2 a refusal (malformed input, more than one project
// hash in a file or across the two files, equal or missing delivery-orchestrator stamps, fewer than 10 rows).
// A project hash separates the benchmark fixture from OffenFlow: they are never pooled. Transcript tokens can exceed what the driver
// recorded, so a coverage figure means "at least".
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SET = path.join(HERE, 'cost-set.json');
const USAGE = `usage: node bench/factory/cost.mjs summary --in si.json [--set cost-set.json] [--json]
       node bench/factory/cost.mjs compare --baseline A.json --candidate B.json [--set cost-set.json] [--json]`;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ROWS = 100_000;
const MIN_FEATURES = 10;
const STAMP_SKILL = 'delivery-orchestrator';
const PROJECT = /^[0-9a-f]{6,64}$/;
const SHA12 = /^[0-9a-f]{12}$/;
const FEATURE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const EPS = 1e-9;

class Refusal extends Error {}
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === '--help' || cmd === '-h') throw new Refusal(USAGE);
  if (cmd !== 'summary' && cmd !== 'compare') throw new Refusal(`unknown or missing command\n${USAGE}`);
  const o = { cmd, in: null, baseline: null, candidate: null, set: null, json: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const value = () => { const v = rest[++i]; if (v === undefined || v.startsWith('--')) throw new Refusal(`${a} needs a value\n${USAGE}`); return v; };
    if (a === '--json') o.json = true;
    else if (a === '--set') o.set = value();
    else if (cmd === 'summary' && a === '--in') o.in = value();
    else if (cmd === 'compare' && a === '--baseline') o.baseline = value();
    else if (cmd === 'compare' && a === '--candidate') o.candidate = value();
    else if (a === '--help' || a === '-h') throw new Refusal(USAGE);
    else throw new Refusal(`unknown argument ${a}\n${USAGE}`);
  }
  if (cmd === 'summary' && !o.in) throw new Refusal(`summary needs --in\n${USAGE}`);
  if (cmd === 'compare' && (!o.baseline || !o.candidate)) throw new Refusal(`compare needs --baseline and --candidate\n${USAGE}`);
  return o;
}

function readJson(file, what) {
  let st;
  try { st = fs.statSync(file); } catch { throw new Refusal(`${what}: cannot read the file`); }
  if (!st.isFile()) throw new Refusal(`${what}: not a regular file`);
  if (st.size > MAX_BYTES) throw new Refusal(`${what}: file is larger than ${MAX_BYTES / 1024 / 1024} MiB`);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { throw new Refusal(`${what}: cannot read the file`); }
  try { return JSON.parse(text); } catch { throw new Refusal(`${what}: not valid JSON`); }
}

const cleanFeature = (v) => (typeof v === 'string' && FEATURE.test(v) ? v : null);
const nonNeg = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

// Validates and copies only the fields used, so nothing from the input object graph is carried along.
function loadRows(file, what, setFile) {
  const doc = readJson(file, what);
  const raw = Array.isArray(doc) ? doc : isObj(doc) && own(doc, 'rows') ? doc.rows : null;
  if (!Array.isArray(raw)) throw new Refusal(`${what}: expected {rows: [...]} from si runs-factory --json, or an array of rows`);
  if (raw.length > MAX_ROWS) throw new Refusal(`${what}: more than ${MAX_ROWS} rows`);
  let keep = null;
  if (setFile) keep = loadSet(setFile);
  const rows = []; let excluded = 0;
  raw.forEach((r, i) => {
    if (!isObj(r)) throw new Refusal(`${what}: row ${i} is not an object`);
    const tokens = nonNeg(r.tokens);
    if (tokens === null) throw new Refusal(`${what}: row ${i} has no finite non-negative tokens`);
    if (typeof r.project !== 'string' || !PROJECT.test(r.project)) throw new Refusal(`${what}: row ${i} has no project hash (re-run si runs-factory); fixture and OffenFlow are never pooled`);
    if (r.feature !== null && r.feature !== undefined && cleanFeature(r.feature) === null) throw new Refusal(`${what}: row ${i} has a malformed feature id`);
    if (r.skills !== undefined && r.skills !== null && !isObj(r.skills)) throw new Refusal(`${what}: row ${i} has malformed skills`);
    let stamp = null;
    if (isObj(r.skills) && own(r.skills, STAMP_SKILL) && isObj(r.skills[STAMP_SKILL]) && typeof r.skills[STAMP_SKILL].sha === 'string' && SHA12.test(r.skills[STAMP_SKILL].sha)) stamp = r.skills[STAMP_SKILL].sha;
    const feature = cleanFeature(r.feature);
    if (keep && !(feature && keep.has(feature))) { excluded++; return; }
    const cc = Number.isInteger(r.criteria_count) && r.criteria_count > 0 ? r.criteria_count : null;
    rows.push({
      feature, project: r.project, stamp, tokens, criteria: cc,
      verdict: r.verdict === 'pass' || r.verdict === 'fail' ? r.verdict : null,
      linked: nonNeg(r.linked_tokens) ?? 0, unlinked: nonNeg(r.unlinked_tokens) ?? 0, missing: nonNeg(r.missing_tokens) ?? 0,
      counted: r.coverage !== null && r.coverage !== undefined && Number.isFinite(r.coverage),
    });
  });
  const projects = new Set(rows.map((r) => r.project));
  if (projects.size > 1) throw new Refusal(`${what}: rows carry ${projects.size} project hashes; fixture and OffenFlow are never pooled (report them separately)`);
  return { rows, excluded, project: rows.length ? rows[0].project : null };
}

function loadSet(file) {
  const doc = readJson(file, 'cost set');
  if (!isObj(doc)) throw new Refusal('cost set: expected an object');
  const ids = new Set();
  for (const key of ['fixture', 'extra']) {
    if (!own(doc, key)) continue;
    if (!Array.isArray(doc[key])) throw new Refusal(`cost set: ${key} must be an array of feature ids`);
    for (const id of doc[key]) { if (cleanFeature(id) === null) throw new Refusal(`cost set: ${key} holds a malformed feature id`); ids.add(id); }
  }
  if (!ids.size) throw new Refusal('cost set: no feature ids');
  return ids;
}

export function percentile(xs, p) {
  const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.min(v.length, Math.max(1, Math.ceil(p * v.length - 1e-9))) - 1];
}
export function median(xs) {
  const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
const perCriterion = (rows) => rows.filter((r) => r.criteria !== null).map((r) => r.tokens / r.criteria);
const passRate = (rows) => (rows.length ? rows.filter((r) => r.verdict === 'pass').length / rows.length : null);

// The attribution rule (Global Constraints): linked tokens are at least 90% of linked + unlinked + missing, on at least 10 features.
function coverageOf(rows) {
  const counted = rows.filter((r) => r.counted);
  const den = counted.reduce((t, r) => t + r.linked + r.unlinked + r.missing, 0);
  const overall = den > 0 ? counted.reduce((t, r) => t + r.linked, 0) / den : null;
  return { features: counted.length, overall, rule_met: counted.length >= MIN_FEATURES && overall !== null && overall >= 0.9 - EPS };
}

function stampOf(file, what, rows) {
  const s = new Set(rows.map((r) => r.stamp));
  if (s.has(null)) throw new Refusal(`${what}: a row has no ${STAMP_SKILL} stamp, so the runs cannot be tied to a skill version`);
  if (s.size > 1) throw new Refusal(`${what}: rows carry ${s.size} different ${STAMP_SKILL} stamps; one baseline or candidate is recorded from one commit`);
  return [...s][0];
}

const pct = (x) => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const num = (x) => (x === null ? 'n/a' : String(Math.round(x)));

function summary(o) {
  const { rows, excluded } = loadRows(o.in, 'input', o.set);
  const tpc = perCriterion(rows);
  const out = {
    n: rows.length, excluded_by_set: excluded,
    features: rows.map((r) => ({ feature: r.feature, tokens: r.tokens, tokens_per_criterion: r.criteria === null ? null : Math.round(r.tokens / r.criteria), verdict: r.verdict })),
    skipped_no_criteria: rows.length - tpc.length,
    median: median(rows.map((r) => r.tokens)), p90: percentile(rows.map((r) => r.tokens), 0.9),
    median_per_criterion: median(tpc), p90_per_criterion: percentile(tpc, 0.9),
    pass_rate: passRate(rows),
    coverage: coverageOf(rows),
  };
  if (o.json) { console.log(JSON.stringify(out, null, 2)); return 0; }
  console.log(`factory cost summary: ${out.n} feature row(s)${excluded ? `, ${excluded} outside the cost set` : ''} (one project; never pooled with another)`);
  console.log('feature | tokens | tokens per criterion | verdict');
  for (const f of out.features) console.log(`${f.feature ?? '?'} | ${f.tokens} | ${f.tokens_per_criterion ?? 'n/a'} | ${f.verdict ?? '-'}`);
  console.log(`median ${num(out.median)} p90 ${num(out.p90)} tokens per feature; per criterion median ${num(out.median_per_criterion)} p90 ${num(out.p90_per_criterion)} (${out.skipped_no_criteria} row(s) skipped: no criteria count)`);
  console.log(`pass rate ${pct(out.pass_rate)}`);
  console.log(`coverage (at least): ${pct(out.coverage.overall)} linked over ${out.coverage.features} feature(s); attribution rule ${out.coverage.rule_met ? 'met' : 'NOT met'} (needs 90% on at least ${MIN_FEATURES})`);
  return 0;
}

function compare(o) {
  const b = loadRows(o.baseline, 'baseline', o.set);
  const c = loadRows(o.candidate, 'candidate', o.set);
  if (b.rows.length < MIN_FEATURES) throw new Refusal(`baseline has ${b.rows.length} row(s); at least ${MIN_FEATURES} are needed`);
  if (c.rows.length < MIN_FEATURES) throw new Refusal(`candidate has ${c.rows.length} row(s); at least ${MIN_FEATURES} are needed`);
  if (b.project !== c.project) throw new Refusal('baseline and candidate carry different project hashes; fixture and OffenFlow are never pooled');
  const sb = stampOf(o.baseline, 'baseline', b.rows);
  const sc = stampOf(o.candidate, 'candidate', c.rows);
  if (sb === sc) throw new Refusal(`baseline and candidate carry the same ${STAMP_SKILL} stamp; the candidate must be recorded from a changed skill`);

  const medB = median(b.rows.map((r) => r.tokens)); const medC = median(c.rows.map((r) => r.tokens));
  const reduction = medB > 0 ? 1 - medC / medB : null;
  const tb = perCriterion(b.rows); const tc = perCriterion(c.rows);
  const pcB = median(tb); const pcC = median(tc);
  const prB = passRate(b.rows); const prC = passRate(c.rows);
  const delta = Math.round((prC - prB) * 100 * 1e6) / 1e6;
  const fb = new Set(b.rows.map((r) => r.feature).filter(Boolean));
  const paired = new Set(c.rows.map((r) => r.feature).filter((f) => f && fb.has(f))).size;
  const covB = coverageOf(b.rows); const covC = coverageOf(c.rows);
  const checks = {
    n_at_least_10: b.rows.length >= MIN_FEATURES && c.rows.length >= MIN_FEATURES,
    reduction_at_least_25: reduction !== null && reduction >= 0.25 - EPS,
    pass_within_5: delta >= -5 - EPS,
    attribution_rule_met: covB.rule_met && covC.rule_met,
    stamps_differ: sb !== sc,
  };
  const out = {
    n_base: b.rows.length, n_cand: c.rows.length, paired,
    median_base: medB, median_cand: medC, reduction,
    per_criterion: { base: pcB, cand: pcC, reduction: pcB > 0 ? 1 - pcC / pcB : null, skipped_base: b.rows.length - tb.length, skipped_cand: c.rows.length - tc.length },
    pass_rate_base: prB, pass_rate_cand: prC, delta_points: delta,
    coverage: { base: covB, cand: covC },
    checks,
  };
  const ok = Object.values(checks).every(Boolean);
  if (o.json) console.log(JSON.stringify(out, null, 2));
  else {
    console.log(`factory cost comparison: ${out.n_base} baseline vs ${out.n_cand} candidate row(s), ${paired} feature(s) in both`);
    console.log(`median tokens per feature ${num(medB)} -> ${num(medC)}: reduction ${pct(reduction)}`);
    console.log(`median tokens per criterion ${num(pcB)} -> ${num(pcC)}: reduction ${pct(out.per_criterion.reduction)} (skipped ${out.per_criterion.skipped_base} baseline, ${out.per_criterion.skipped_cand} candidate: no criteria count)`);
    console.log(`pass rate ${pct(prB)} -> ${pct(prC)} (${delta >= 0 ? '+' : ''}${delta.toFixed(1)} points)`);
    console.log(`coverage (at least): baseline ${pct(covB.overall)}, candidate ${pct(covC.overall)}`);
    for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
    console.log(ok ? 'RESULT: every check holds' : 'RESULT: a check failed');
  }
  return ok ? 0 : 3;
}

async function main(argv) {
  try {
    const o = parseArgs(argv);
    return o.cmd === 'summary' ? summary(o) : compare(o);
  } catch (e) {
    if (e instanceof Refusal) { console.error(e.message); return 2; }
    console.error(`cost.mjs: unexpected failure (${e && e.name ? e.name : 'error'}); input rejected`);
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
export { main };
