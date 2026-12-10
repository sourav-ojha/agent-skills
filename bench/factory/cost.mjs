#!/usr/bin/env node
// Phase 4 cost summary and comparison for factory runs (docs/factory/specs/phase-4-efficiency.md, exit criterion 2).
// Zero dependencies. Reads the JSON that `si runs-factory --json` prints ({rows, summary}, or a bare array of rows); never starts a
// model session and prints metadata only (feature ids, counts, token numbers: no transcript text, no project hash, no paths).
//
//   node bench/factory/cost.mjs summary --in si.json [--in si-ui.json ...] [--set cost-set.json] [--json]
//   node bench/factory/cost.mjs compare --baseline A.json [--baseline A-ui.json ...] --candidate B.json [--candidate B-ui.json ...] [--set cost-set.json] [--json]
//   node bench/factory/cost.mjs routes --in a.json --in b.json [--in c.json ...] [--set cost-set.json] [--json]
//
// One file holds one project (one bench repository; `si runs-factory --repo` reads one repo). Several files per side are pooled, one
// project per file: rows are keyed by (project, feature), so the same feature id in two repositories is two features; a file with
// more than one project hash, or two files of one side with the same project, are refused. compare needs the SAME set of projects on
// both sides; routes groups its files by route string and needs the same set of projects under every route.
//
// Exit codes: 0 every check holds, 3 the comparison ran but a check failed, 2 a refusal (malformed input, more than one project
// hash in a file, a project given twice on one side or missing on one side, equal or missing delivery-orchestrator stamps, fewer
// than 10 paired features).
// routes: 0 a route is picked, 3 it ran but no route is picked (fewer than 10 shared features), 2 a refusal (also: fewer than two files,
// a file without one valid CONFIGURED route string (a row from an older record has only a derived one), equal route strings, differing or missing stamps, mixed projects, a zero-token or
// null-coverage shared row). The files must carry the SAME skill stamp (same code, only config differs) and DIFFERENT route strings.
// A project hash separates the benchmark fixture from OffenFlow: they are never pooled. Transcript tokens can exceed what the driver
// recorded, so a coverage figure means "at least".
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SET = path.join(HERE, 'cost-set.json');
const USAGE = `usage: node bench/factory/cost.mjs summary --in si.json [--in ...] [--set cost-set.json] [--json]
       node bench/factory/cost.mjs compare --baseline A.json [--baseline ...] --candidate B.json [--candidate ...] [--set cost-set.json] [--json]
       node bench/factory/cost.mjs routes --in a.json --in b.json [--in c.json ...] [--set cost-set.json] [--json]
       (one file per project; several files per side are pooled by (project, feature))`;
const MAX_ROUTES = 8;
const MAX_FILES = 16;
const MODEL_RE = '(?:default|[A-Za-z0-9][A-Za-z0-9._:-]{0,79}(?:\\[[0-9a-z]{1,8}\\])?)';
const ROUTE = new RegExp(`^builder=${MODEL_RE};author=${MODEL_RE};evaluator=${MODEL_RE}$`);
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ROWS = 100_000;
const MIN_FEATURES = 10;
const STAMP_SKILL = 'delivery-orchestrator';
const PROJECT = /^[0-9a-f]{6,64}$/;
const SHA12 = /^[0-9a-f]{12}$/;
const FEATURE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

class Refusal extends Error {}
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === '--help' || cmd === '-h') throw new Refusal(USAGE);
  if (cmd !== 'summary' && cmd !== 'compare' && cmd !== 'routes') throw new Refusal(`unknown or missing command\n${USAGE}`);
  const o = { cmd, in: [], baseline: [], candidate: [], set: null, json: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const value = () => { const v = rest[++i]; if (v === undefined || v.startsWith('--')) throw new Refusal(`${a} needs a value\n${USAGE}`); return v; };
    if (a === '--json') o.json = true;
    else if (a === '--set') o.set = value();
    else if ((cmd === 'summary' || cmd === 'routes') && a === '--in') o.in.push(value());
    else if (cmd === 'compare' && a === '--baseline') o.baseline.push(value());
    else if (cmd === 'compare' && a === '--candidate') o.candidate.push(value());
    else if (a === '--help' || a === '-h') throw new Refusal(USAGE);
    else throw new Refusal(`unknown argument ${a}\n${USAGE}`);
  }
  if (cmd === 'summary' && !o.in.length) throw new Refusal(`summary needs --in\n${USAGE}`);
  if (cmd === 'routes' && (o.in.length < 2 || o.in.length > MAX_FILES)) throw new Refusal(`routes needs 2 to ${MAX_FILES} --in files (one per route and project)\n${USAGE}`);
  if (cmd === 'compare' && (!o.baseline.length || !o.candidate.length)) throw new Refusal(`compare needs --baseline and --candidate\n${USAGE}`);
  for (const k of ['in', 'baseline', 'candidate']) if (o[k].length > MAX_FILES) throw new Refusal(`at most ${MAX_FILES} --${k} files\n${USAGE}`);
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
// ts_end of an si row (the record's end time): an ISO time of at most 40 characters, else null.
const tsOf = (v) => (typeof v === 'string' && v.length <= 40 && /^\d{4}-\d{2}-\d{2}T/.test(v) && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);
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
    const ts = tsOf(r.ts_end);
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
      feature, project: r.project, stamp, ts, idx: i, route: typeof r.route === 'string' && ROUTE.test(r.route) ? r.route : null, cfg: r.route_configured === true, tokens, criteria: cc, run: typeof r.run === 'string' && r.run.length <= 200 ? r.run : null,
      verdict: r.verdict === 'pass' || r.verdict === 'fail' ? r.verdict : null,
      linked: nonNeg(r.linked_tokens) ?? 0, unlinked: nonNeg(r.unlinked_tokens) ?? 0, missing: nonNeg(r.missing_tokens) ?? 0,
      counted: r.coverage !== null && r.coverage !== undefined && Number.isFinite(r.coverage),
    });
  });
  // Per stamp: were rows recorded with configured routes (models), without, or both? Both at one stamp means legacy and configured
  // runs of the same code would be summed as retries of one feature (the parked Task 9 minor), so compare and summary refuse it.
  const cfgKinds = new Map();
  for (const r of rows) { const k = cfgKinds.get(r.stamp) || new Set(); k.add(r.cfg); cfgKinds.set(r.stamp, k); }
  const projects = new Set(rows.map((r) => r.project));
  if (projects.size > 1) throw new Refusal(`${what}: rows carry ${projects.size} project hashes; fixture and OffenFlow are never pooled (report them separately)`);
  // Cumulative cost across attempts. si runs-factory emits one row per (run, feature): a retry in a later run is a separate row of the
  // same feature, and all of them are kept here. Their tokens are SUMMED (an earlier attempt's spend is part of what it took to merge
  // the feature) and the feature counts as pass only when its LAST attempt passes. Attempt order is the row's ts_end (the record's end
  // time, which si copies into every row), then file order; a row without a valid ts_end sorts before the dated ones. So a reordered or
  // concatenated file cannot flip a verdict (run ids are opaque, not ordered). A (run, feature) pair seen twice in one file is a copy,
  // not an attempt: the later one replaces the earlier and the replacement is counted. Rows without a usable feature id stay as they are.
  const attempts = new Map(); const unnamed = [];
  let duplicates = 0;
  for (const r of rows) {
    if (r.feature === null) { unnamed.push(r); continue; }
    const list = attempts.get(r.feature) || [];
    const same = r.run === null ? -1 : list.findIndex((x) => x.run === r.run);
    if (same >= 0) { list[same] = r; duplicates++; } else list.push(r);
    attempts.set(r.feature, list);
  }
  const merged = [];
  for (const list of attempts.values()) {
    list.sort((a, b) => (a.ts ?? -Infinity) - (b.ts ?? -Infinity) || a.idx - b.idx);
    const last = list[list.length - 1];
    const sum = (k) => list.reduce((t, x) => t + x[k], 0);
    const m = { ...last, attempts: list.length, stamps: new Set(list.map((x) => x.stamp)), routes: new Set(list.map((x) => x.route)), cfgRoutes: new Set(list.filter((x) => x.cfg).map((x) => x.route)), legacy: list.some((x) => !x.cfg), tokens: sum('tokens'), linked: sum('linked'), unlinked: sum('unlinked'), missing: sum('missing'), counted: list.every((x) => x.counted) };
    for (const k of ['tokens', 'linked', 'unlinked', 'missing']) if (!Number.isFinite(m[k])) throw new Refusal(`${what}: token totals of feature ${last.feature} are not finite`);
    merged.push(m);
  }
  for (const r of unnamed) { r.attempts = 1; r.stamps = new Set([r.stamp]); r.routes = new Set([r.route]); r.cfgRoutes = new Set(r.cfg ? [r.route] : []); r.legacy = !r.cfg; }
  return { rows: [...merged, ...unnamed], excluded, duplicates, cfgKinds, project: rows.length ? rows[0].project : null };
}

// Several files of one side (one per bench repository), pooled. Each file is one project (loadRows refuses more); two files with the
// same project are refused (a file passed or cut twice would count its features twice). Rows get key = (project, feature): pairing,
// attempts and every per-feature rule stay per project, so the same feature id in two repositories is never conflated.
function loadSide(files, what, setFile) {
  const parts = files.map((f, i) => loadRows(f, files.length > 1 ? `${what} file ${i + 1}` : what, setFile));
  const projects = [];
  for (const p of parts) {
    if (p.project === null) continue;
    if (projects.includes(p.project)) throw new Refusal(`${what}: two files carry the same project hash; give one file per bench repository (a file passed or cut twice would count its features twice)`);
    projects.push(p.project);
  }
  const cfgKinds = new Map();
  for (const p of parts) for (const [stamp, k] of p.cfgKinds) { const all = cfgKinds.get(stamp) || new Set(); for (const v of k) all.add(v); cfgKinds.set(stamp, all); }
  const rows = parts.flatMap((p) => p.rows.map((r) => ({ ...r, key: r.feature === null ? null : `${r.project}\u0000${r.feature}`, pi: projects.indexOf(r.project) + 1 })));
  return { rows, projects, excluded: parts.reduce((t, p) => t + p.excluded, 0), duplicates: parts.reduce((t, p) => t + p.duplicates, 0), cfgMixed: [...cfgKinds.values()].some((k) => k.size > 1) };
}
const sameProjects = (a, b) => a.length === b.length && a.every((p) => b.includes(p));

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
  const held = [...ids].filter((id) => heldOut().has(id));
  if (held.length) throw new Refusal(`cost set: ${held.join(', ')} ${held.length > 1 ? 'are' : 'is'} a sealed held-out feature; held-out features are never used for selection or cost runs`);
  return ids;
}

// The sealed held-out feature ids: every case with set "heldout" in the bench's case lists (api, ui, infra).
export const HELDOUT_LISTS = ['cases', 'cases-ui', 'cases-infra'].map((d) => path.join(HERE, d, 'cases.json'));
let heldCache = null;
function heldOut() {
  if (heldCache) return heldCache;
  const out = new Set();
  for (const f of HELDOUT_LISTS) {
    const doc = readJson(f, `held-out list ${path.basename(path.dirname(f))}/cases.json`);
    if (!isObj(doc) || !Array.isArray(doc.cases)) throw new Refusal(`held-out list ${path.basename(path.dirname(f))}/cases.json: expected {cases: [...]}`);
    for (const c of doc.cases) if (isObj(c) && c.set === 'heldout' && cleanFeature(c.feature)) out.add(c.feature);
  }
  heldCache = out;
  return out;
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
  const lin = counted.reduce((t, r) => t + r.linked, 0);
  const overall = den > 0 ? lin / den : null;
  return { features: counted.length, overall, rule_met: counted.length >= MIN_FEATURES && den > 0 && lin * 10 >= den * 9 };
}

function stampOf(what, rows) {
  const s = new Set(rows.flatMap((r) => [...r.stamps]));
  if (s.has(null)) throw new Refusal(`${what}: a row has no ${STAMP_SKILL} stamp, so the runs cannot be tied to a skill version`);
  if (s.size > 1) throw new Refusal(`${what}: rows carry ${s.size} different ${STAMP_SKILL} stamps; one baseline or candidate is recorded from one commit`);
  return [...s][0];
}

// One stamp, and either every row with a configured route (route_configured true) or none: a legacy baseline (no models) keeps working.
function noCfgMix(what, l) {
  if (l.cfgMixed) throw new Refusal(`${what}: rows of one ${STAMP_SKILL} stamp mix route_configured true and false (records with and without models); they would be summed as retries, so cut the file with si runs-factory --route, or record it again`);
}

function routeOf(what, rows) {
  if (rows.some((r) => r.legacy)) throw new Refusal(`${what}: a row has a route derived from its sessions, not a configured one (records from before si wrote route_configured); a derived route is not a trustworthy label, re-record it`);
  const s = new Set(rows.flatMap((r) => [...r.routes]));
  if (s.has(null)) throw new Refusal(`${what}: a row has no valid route string (builder=<model|default>;author=...;evaluator=...); re-run si runs-factory`);
  if (s.size > 1) throw new Refusal(`${what}: rows carry ${s.size} different route strings; one file is recorded under one route`);
  return [...s][0];
}

// compare: a file records one run configuration. Rows of several routes (a route comparison made at the same stamp) would be summed as
// retries of one feature, so they are refused. Only CONFIGURED routes (si row route_configured: true, from the record's `models`) count:
// a route derived from sessions (older records) can differ between features of one run and is tolerated here; `routes` refuses it.
function singleRoute(what, rows) {
  const s = new Set(rows.flatMap((r) => [...r.cfgRoutes]));
  if (s.size > 1) throw new Refusal(`${what}: rows carry ${s.size} different configured route strings; cut one route out of the records file with si runs-factory --route`);
}

const pct = (x) => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const num = (x) => (x === null ? 'n/a' : String(Math.round(x)));

// A row enters a token median only when it is a merged (verdict pass) feature with measured tokens and a coverage figure.
const usable = (r) => r.verdict === 'pass' && r.tokens > 0 && r.counted;

function summary(o) {
  const l = loadSide(o.in, 'input', o.set);
  const { rows, excluded, duplicates } = l;
  stampOf('input', rows); noCfgMix('input', l);
  const pass = rows.filter((r) => r.verdict === 'pass');
  const used = pass.filter(usable);
  const tpc = perCriterion(used);
  const out = {
    n: rows.length, projects: l.projects.length, excluded_by_set: excluded, duplicates_replaced: duplicates,
    n_pass: pass.length, n_not_pass: rows.length - pass.length, n_pass_unusable: pass.length - used.length,
    features: rows.map((r) => ({ feature: r.feature, project: r.pi, tokens: r.tokens, tokens_per_criterion: r.criteria === null ? null : Math.round(r.tokens / r.criteria), verdict: r.verdict, attempts: r.attempts })),
    retried_features: rows.filter((r) => r.attempts > 1).length,
    skipped_no_criteria: used.length - tpc.length,
    median: median(used.map((r) => r.tokens)), p90: percentile(used.map((r) => r.tokens), 0.9),
    median_per_criterion: median(tpc), p90_per_criterion: percentile(tpc, 0.9),
    pass_rate: passRate(rows),
    needs: MIN_FEATURES, have: used.length,
    coverage: coverageOf(used),
  };
  if (o.json) { console.log(JSON.stringify(out, null, 2)); return 0; }
  console.log(`factory cost summary: ${out.n} feature row(s)${excluded ? `, ${excluded} outside the cost set` : ''}${duplicates ? `, ${duplicates} earlier record(s) of a retried feature replaced` : ''} (${out.projects} project(s), one file each, pooled by (project, feature))`);
  console.log('project | feature | tokens (all attempts) | tokens per criterion | verdict | attempts');
  for (const f of out.features) console.log(`${f.project} | ${f.feature ?? '?'} | ${f.tokens} | ${f.tokens_per_criterion ?? 'n/a'} | ${f.verdict ?? '-'} | ${f.attempts}`);
  console.log(`median ${num(out.median)} p90 ${num(out.p90)} tokens per merged feature, cumulative over all attempts, retried features ${out.retried_features} (verdict pass only; ${out.n_not_pass} not-pass row(s) and ${out.n_pass_unusable} pass row(s) without tokens or coverage left out); per criterion median ${num(out.median_per_criterion)} p90 ${num(out.p90_per_criterion)} (${out.skipped_no_criteria} row(s) skipped: no criteria count)`);
  console.log(`pass rate ${pct(out.pass_rate)} over all ${out.n} row(s)`);
  console.log(`coverage (at least): ${pct(out.coverage.overall)} linked over ${out.coverage.features} feature(s); attribution rule ${out.coverage.rule_met ? 'met' : 'NOT met'} (needs 90% on at least ${MIN_FEATURES})`);
  console.log(`needs ${MIN_FEATURES} merged features; have ${used.length}${used.length < MIN_FEATURES ? ' (not enough for a comparison)' : ''}`);
  return 0;
}

// The metric is evaluated over the PAIRED set only: features that are verdict pass on both sides, one record per feature, the same
// list on both sides (Ruling 14). Dropping or failing features in the candidate therefore cannot lower the median. The pass rate
// is over the baseline feature list: a baseline feature missing or not passing in the candidate counts as not passed.
function compare(o) {
  const b = loadSide(o.baseline, 'baseline', o.set);
  const c = loadSide(o.candidate, 'candidate', o.set);
  if (!sameProjects(b.projects, c.projects)) throw new Refusal(`baseline and candidate cover different project hashes (baseline ${b.projects.length}, candidate ${c.projects.length}); give one file per bench repository on each side, the same repositories on both (fixture and OffenFlow are never pooled)`);
  const sb = stampOf('baseline', b.rows);
  const sc = stampOf('candidate', c.rows);
  singleRoute('baseline', b.rows); singleRoute('candidate', c.rows);
  noCfgMix('baseline', b); noCfgMix('candidate', c);
  if (sb === sc) throw new Refusal(`baseline and candidate carry the same ${STAMP_SKILL} stamp; the candidate must be recorded from a changed skill`);

  const named = (rows) => new Map(rows.filter((r) => r.key !== null).map((r) => [r.key, r]));
  const mb = named(b.rows); const mc = named(c.rows);
  const pairedIds = [...mb.keys()].filter((f) => mc.has(f) && mb.get(f).verdict === 'pass' && mc.get(f).verdict === 'pass');
  if (pairedIds.length < MIN_FEATURES) throw new Refusal(`only ${pairedIds.length} feature(s) are verdict pass on both sides; needs ${MIN_FEATURES} (baseline ${mb.size} feature(s), candidate ${mc.size})`);
  const pb = pairedIds.map((f) => mb.get(f)); const pc = pairedIds.map((f) => mc.get(f));
  const bad = [...pb, ...pc].filter((r) => !usable(r)).length;
  if (bad) throw new Refusal(`${bad} paired row(s) have no tokens or no coverage figure; re-run si runs-factory (a zero-token row is never entered in a median)`);

  const medB = median(pb.map((r) => r.tokens)); const medC = median(pc.map((r) => r.tokens));
  const reduction = 1 - medC / medB;
  const tb = perCriterion(pb); const tc = perCriterion(pc);
  const pcB = median(tb); const pcC = median(tc);
  const baseList = [...mb.keys()];
  const passB = baseList.filter((f) => mb.get(f).verdict === 'pass').length;
  const passC = baseList.filter((f) => mc.has(f) && mc.get(f).verdict === 'pass').length;
  const prB = passB / baseList.length; const prC = passC / baseList.length;
  const delta = Math.round((prC - prB) * 100 * 1e6) / 1e6;
  const covB = coverageOf(pb); const covC = coverageOf(pc);
  const checks = {
    n_at_least_10: pairedIds.length >= MIN_FEATURES,
    reduction_at_least_25: medC * 4 <= medB * 3,
    pass_within_5: (passB - passC) * 100 <= 5 * baseList.length,
    attribution_rule_met: covB.rule_met && covC.rule_met,
    stamps_differ: sb !== sc,
  };
  // Per project (numbered in baseline file order; the hash is never printed): paired count and medians, next to the pooled metric.
  const perProject = b.projects.map((p, i) => {
    const ids = pairedIds.filter((k) => mb.get(k).project === p);
    return { project: i + 1, paired: ids.length, median_base: median(ids.map((k) => mb.get(k).tokens)), median_cand: median(ids.map((k) => mc.get(k).tokens)) };
  });
  const out = {
    n_base: mb.size, n_cand: mc.size, paired: pairedIds.length, projects: b.projects.length, per_project: perProject,
    n_only_base: [...mb.keys()].filter((f) => !mc.has(f)).length, n_only_cand: [...mc.keys()].filter((f) => !mb.has(f)).length,
    retried_features_base: pb.filter((r) => r.attempts > 1).length, retried_features_cand: pc.filter((r) => r.attempts > 1).length,
    total_tokens_base: b.rows.reduce((t, r) => t + r.tokens, 0), total_tokens_cand: c.rows.reduce((t, r) => t + r.tokens, 0),
    duplicates_replaced_base: b.duplicates, duplicates_replaced_cand: c.duplicates,
    median_base: medB, median_cand: medC, reduction,
    per_criterion: { base: pcB, cand: pcC, reduction: pcB > 0 ? 1 - pcC / pcB : null, skipped_base: pb.length - tb.length, skipped_cand: pc.length - tc.length },
    pass_rate_base: prB, pass_rate_cand: prC, delta_points: delta,
    coverage: { base: covB, cand: covC },
    checks,
  };
  const ok = Object.values(checks).every(Boolean);
  if (o.json) console.log(JSON.stringify(out, null, 2));
  else {
    console.log(`factory cost comparison over ${out.paired} paired merged feature(s) (verdict pass on both sides); baseline ${out.n_base} feature(s), candidate ${out.n_cand}; only in baseline ${out.n_only_base}, only in candidate ${out.n_only_cand}; copies replaced ${b.duplicates}/${c.duplicates}; retried paired features ${out.retried_features_base}/${out.retried_features_cand} (tokens are cumulative over every attempt); total tokens over all rows ${out.total_tokens_base} -> ${out.total_tokens_cand}`);
    console.log(`median tokens per merged feature ${num(medB)} -> ${num(medC)}: reduction ${pct(reduction)}${out.projects > 1 ? ` (pooled over ${out.projects} projects)` : ''}`);
    if (out.projects > 1) for (const p of perProject) console.log(`  project ${p.project}: ${p.paired} paired, median ${num(p.median_base)} -> ${num(p.median_cand)}`);
    console.log(`median tokens per criterion ${num(pcB)} -> ${num(pcC)}: reduction ${pct(out.per_criterion.reduction)} (skipped ${out.per_criterion.skipped_base} baseline, ${out.per_criterion.skipped_cand} candidate: no criteria count)`);
    console.log(`pass rate over the baseline feature list ${pct(prB)} -> ${pct(prC)} (${delta >= 0 ? '+' : ''}${delta.toFixed(1)} points)`);
    console.log(`coverage (at least): baseline ${pct(covB.overall)}, candidate ${pct(covC.overall)}`);
    for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
    console.log(ok ? 'RESULT: every check holds' : 'RESULT: a check failed');
  }
  return ok ? 0 : 3;
}

// routes: the same features under several model routes (Task 9). Compared on the features PRESENT IN EVERY FILE only (a route cannot look
// good by skipping hard features); a feature missing from some file is excluded from all and counted in only_in_some. Per route over
// the shared list: pass_rate = last-attempt passes / shared; median_tokens = median cumulative tokens of the shared features that PASSED
// under that route (conditional on passing: read it next to pass_rate); tokens_per_attempted = all cumulative tokens of the route over
// every shared feature / shared (a route cannot win by failing cheap or expensive). pick = the lowest tokens_per_attempted among the
// routes whose pass rate is within 5 points of the best (integer arithmetic at the boundary); ties: higher pass rate, then the smaller
// route string. With fewer than 10 shared features pick is null.
function routes(o) {
  const files = o.in.map((f, i) => { const l = loadRows(f, `file ${i + 1}`, o.set); return { what: `file ${i + 1}`, ...l, stamp: stampOf(`file ${i + 1}`, l.rows), route: routeOf(`file ${i + 1}`, l.rows) }; });
  if (new Set(files.map((f) => f.stamp)).size > 1) throw new Refusal(`files carry different ${STAMP_SKILL} stamps; routes are compared on one skill version (same code, only config differs)`);
  // Files of one route string are pooled (one file per project); the routes must cover the same projects.
  const byRoute = new Map();
  for (const f of files) { const g = byRoute.get(f.route) || []; g.push(f); byRoute.set(f.route, g); }
  if (byRoute.size < 2) throw new Refusal('every file carries the same route string; routes compares at least two different routes (files of one route are pooled only when they hold different projects)');
  if (byRoute.size > MAX_ROUTES) throw new Refusal(`more than ${MAX_ROUTES} different routes`);
  const groups = [...byRoute.entries()].map(([route, fs_], gi) => {
    const projects = [];
    for (const f of fs_) {
      if (f.project === null) continue;
      if (projects.includes(f.project)) throw new Refusal(`route ${gi + 1}: two files of one route string carry the same project hash; each file must be recorded under a different route, or hold a different project`);
      projects.push(f.project);
    }
    return { what: `route ${gi + 1}`, route, projects, rows: fs_.flatMap((f) => f.rows) };
  });
  if (groups.some((g) => !sameProjects(g.projects, groups[0].projects))) throw new Refusal('the routes cover different project hashes; give the same bench repositories under every route (fixture and OffenFlow are never pooled)');
  const maps = groups.map((g) => new Map(g.rows.filter((r) => r.feature !== null).map((r) => [`${r.project}\u0000${r.feature}`, r])));
  const all = new Set(maps.flatMap((m) => [...m.keys()]));
  const shared = [...all].filter((f) => maps.every((m) => m.has(f))).sort();
  const bad = maps.reduce((t, m) => t + shared.filter((f) => !usable({ ...m.get(f), verdict: 'pass' })).length, 0);
  if (bad) throw new Refusal(`${bad} shared row(s) have no tokens or no coverage figure; re-run si runs-factory (a zero-token row is never entered in a comparison)`);
  const n = shared.length;
  const setIds = o.set ? loadSet(o.set) : null;
  const absentOf = (m) => { if (!setIds) return 0; const have = new Set([...m.values()].map((r) => r.feature)); return [...setIds].filter((id) => !have.has(id)).length; };
  const dropped = files.reduce((t, f) => t + f.rows.filter((r) => r.feature === null).length, 0);
  const per = groups.map((f, i) => {
    const rs = shared.map((id) => maps[i].get(id));
    const passed = rs.filter((r) => r.verdict === 'pass');
    const total = rs.reduce((t, r) => t + r.tokens, 0);
    if (!Number.isFinite(total)) throw new Refusal(`${f.what}: token totals are not finite`);
    return { route: f.route, n, passed: passed.length, pass_rate: n ? passed.length / n : null, median_tokens: median(passed.map((r) => r.tokens)), tokens_per_attempted: n ? total / n : null, total_tokens: total, retried_features: rs.filter((r) => r.attempts > 1).length, absent: absentOf(maps[i]) };
  });
  let pick = null; let reason = null;
  if (per.some((r) => r.absent > 0)) reason = 'not all set features attempted under every route; the comparison would skip the features a route did not run';
  else if (n < MIN_FEATURES) reason = `not enough features: ${n} shared by every route, needs ${MIN_FEATURES}`;
  else if (Math.max(...per.map((r) => r.passed)) === 0) reason = 'no route passed any shared feature; nothing to pick';
  else {
    const best = Math.max(...per.map((r) => r.passed));
    const eligible = per.filter((r) => (best - r.passed) * 100 <= 5 * n);
    eligible.sort((a, b) => a.total_tokens - b.total_tokens || b.passed - a.passed || (a.route < b.route ? -1 : a.route > b.route ? 1 : 0));
    pick = eligible[0].route;
    reason = `lowest tokens per attempted feature among the routes within 5 points of the best pass rate (${pct(best / n)})`;
  }
  const out = { shared: n, only_in_some: all.size - n, dropped_rows: dropped, routes: per.map(({ total_tokens, ...r }) => ({ ...r, total_tokens })), pick, reason };
  if (o.json) console.log(JSON.stringify(out, null, 2));
  else {
    console.log(`factory route comparison over ${n} feature(s) present under every route; ${out.only_in_some} feature(s) in only some routes are left out of all${dropped ? `; ${dropped} row(s) without a feature id are not compared` : ''}${setIds ? `; set features absent per route: ${per.map((r) => r.absent).join('/')}` : ''} (tokens are cumulative over every attempt; a feature passes when its last attempt passes)`);
    console.log('route | features | pass rate | tokens per attempted feature | median tokens of passed features (conditional on passing)');
    for (const r of per) console.log(`${r.route} | ${r.n} | ${pct(r.pass_rate)} | ${num(r.tokens_per_attempted)} | ${num(r.median_tokens)}`);
    console.log(pick ? `PICK ${pick}: ${reason}` : `NO PICK: ${reason}`);
  }
  return pick ? 0 : 3;
}

async function main(argv) {
  try {
    const o = parseArgs(argv);
    return o.cmd === 'summary' ? summary(o) : o.cmd === 'routes' ? routes(o) : compare(o);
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
