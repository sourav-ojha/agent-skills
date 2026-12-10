// Preflight token estimate for `deliver init --dry-run`. Advisory only: it reads the driver's own run records
// (FACTORY_HOME/records/<repo-key>.jsonl) and never blocks, parks or changes anything. Zero dependencies.
// The records file is UNTRUSTED input (a file in the user's home that anything running as the user could have written): it is read
// without following links, capped in size, line count and line length, every number is validated, and nothing taken from record
// text reaches the output: the output holds queue ids, numbers and the fixed texts below.
import fs from 'node:fs';
import path from 'node:path';
import { latestPerFeature } from './runrecord.mjs';
import { tokensOf } from './usage.mjs';

export const MAX_BYTES = 16 * 1024 * 1024;
const MAX_LINES = 50000, MAX_LINE = 1024 * 1024, MAX_SESSIONS = 1000, MAX_COUNT = 1e9, NEWEST = 500, MIN_RECORDS = 3;
export const BASIS = 'advisory: nearest-rank median and p90 of tokens per verified feature (the last attempt passed) in this machine\'s driver records for this repository; the tokens of every attempt of a feature are summed, cache reads are not counted. median, p90 and total_median are TOTAL tokens (builder, evaluator and author); builder_median and builder_p90 count builder sessions only, which is what budgets.feature.tokens caps, so over_budget compares the builder p90 with budget_tokens (evaluator tokens count against verify_tokens). With fewer than 10 features the p90 is the maximum';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const own = (o, k) => (Object.hasOwn(o, k) ? o[k] : undefined);

export function readDriverRecords(file) {
  const none = (problem) => ({ records: [], problem });
  let fd = null;
  try {
    const dir = path.dirname(file);
    let ds;
    try { ds = fs.lstatSync(dir); } catch (e) { return e.code === 'ENOENT' ? none(null) : none('the records folder cannot be read'); }
    if (ds.isSymbolicLink() || !ds.isDirectory()) return none('the records folder is a link or not a folder');
    let fs0;
    try { fs0 = fs.lstatSync(file); } catch (e) { return e.code === 'ENOENT' ? none(null) : none('the records file cannot be read'); }
    if (fs0.isSymbolicLink()) return none('the records file is a link');
    if (!fs0.isFile()) return none('the records file is not a regular file');
    if (fs0.size > MAX_BYTES) return none('the records file is over 16 MiB');
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return none('the records file is not a regular file');
    if (st.size > MAX_BYTES) return none('the records file is over 16 MiB');
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < buf.length) { const n = fs.readSync(fd, buf, off, buf.length - off, off); if (n <= 0) break; off += n; }
    const lines = buf.toString('utf8', 0, off).split('\n').slice(-MAX_LINES);
    const records = [];
    for (const l of lines) {
      if (!l || l.length > MAX_LINE) continue;
      let v; try { v = JSON.parse(l); } catch { continue; }
      if (isObj(v)) records.push(v);
    }
    return { records, problem: null };
  } catch { return none('the records file cannot be read'); } finally { if (fd !== null) try { fs.closeSync(fd); } catch { /* closed */ } }
}

export const sizeBucket = (n) => (!Number.isInteger(n) || n < 0 ? null : n <= 3 ? 'S' : n <= 7 ? 'M' : 'L');

// A count is valid when absent or a finite number from 0 to 1e9; anything else makes the whole figure null.
const count = (v) => (v === undefined || v === null ? 0 : typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_COUNT ? v : null);

// builderOnly: builder sessions only (what budgets.feature.tokens enforces; no evaluator, no author tokens), same validation.
export function featureTokens(rec, builderOnly = false) {
  if (!isObj(rec)) return null;
  const ss = own(rec, 'sessions');
  let total = 0;
  if (Array.isArray(ss)) {
    for (const s of ss.slice(0, MAX_SESSIONS)) {
      if (!isObj(s) || own(s, 'role') === 'author' || (builderOnly && own(s, 'role') !== 'builder')) continue;
      const e = { in: count(own(s, 'in')), out: count(own(s, 'out')), cache_create: count(own(s, 'cache_create')) };
      if (e.in === null || e.out === null || e.cache_create === null) return null;
      total += tokensOf(e);
    }
  }
  const a = builderOnly ? 0 : count(own(rec, 'author_tokens'));
  if (a === null) return null;
  return total + a;
}

// Same functions as bench/factory/cost.mjs (nearest-rank percentile, median of the two middle values for an even count).
function percentile(xs, p) {
  const v = [...xs].sort((a, b) => a - b);
  return v.length ? v[Math.min(v.length, Math.max(1, Math.ceil(p * v.length - 1e-9))) - 1] : null;
}
function median(xs) {
  const v = [...xs].sort((a, b) => a - b);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

// Features are summed over their attempts (cumulative cost, as bench/factory/cost.mjs): a feature counts when its LAST attempt has
// verdict pass. A feature with an attempt whose tokens are invalid, or no tokens at all, is left out (never summed into the estimate).
function verifiedFeatures(records) {
  const latest = latestPerFeature(records.filter(isObj));
  const by = new Map();
  latest.forEach((r, i) => {
    const f = own(r, 'feature');
    if (typeof f !== 'string' || f.length > 200) return;
    const e = by.get(f) || { attempts: [], at: 0 };
    e.attempts.push(r); e.at = i; by.set(f, e);
  });
  const out = [];
  for (const { attempts, at } of by.values()) {
    const last = attempts[attempts.length - 1];
    if (own(last, 'verdict') !== 'pass') continue;
    let tokens = 0, builder = 0, bad = false;
    for (const a of attempts) { const t = featureTokens(a), b = featureTokens(a, true); if (t === null || b === null) { bad = true; break; } tokens += t; builder += b; }
    if (bad || !(tokens > 0) || !(builder > 0)) continue;
    out.push({ at, tokens, builder, bucket: sizeBucket(own(last, 'criteria_count')) });
  }
  return out.sort((a, b) => a.at - b.at).slice(-NEWEST);
}

export function estimate(records, queue, budgetTokens) {
  const rows = verifiedFeatures(Array.isArray(records) ? records : []);
  const enough = rows.length >= MIN_RECORDS;
  const features = (Array.isArray(queue) ? queue : []).map((q) => {
    const bucket = sizeBucket(q.criteria_count);
    let use = bucket ? rows.filter((r) => r.bucket === bucket) : [];
    let fallback = false;
    if (use.length < MIN_RECORDS) { use = rows; fallback = true; }
    const xs = use.map((r) => r.tokens), bs = use.map((r) => r.builder);
    return {
      id: q.id, bucket, n: enough ? xs.length : rows.length, median: enough ? Math.round(median(xs)) : null, p90: enough ? percentile(xs, 0.9) : null,
      builder_median: enough ? Math.round(median(bs)) : null, builder_p90: enough ? percentile(bs, 0.9) : null, fallback: enough ? fallback : false,
    };
  });
  const ok = enough && features.length > 0;
  return {
    basis: BASIS, merged_records: rows.length, features,
    total_median: ok ? features.reduce((t, f) => t + f.median, 0) : null,
    budget_tokens: budgetTokens,
    over_budget: features.filter((f) => f.builder_p90 !== null && f.builder_p90 > budgetTokens).map((f) => f.id),
    note: enough ? null : `no estimate: ${rows.length} verified record(s)`,
  };
}
