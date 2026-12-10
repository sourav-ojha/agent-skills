// Join factory run records (<project>/.skill-runs/factory-runs.jsonl) to transcript token turns. Pure; no I/O.
// A turn belongs to a record when it is from the same project hash and its timestamp is inside [ts_start, ts_end].
// A turn that falls inside several records' windows is counted in each and marks them all 'ambiguous'.
import { STAGES, subagentRole, sessionTurns, splitStages } from './stages.mjs';

// Latest record per (run, feature): a feature can be written more than once (e.g. failed, then merged).
export function latestPerFeature(lines) {
  const by = new Map();
  for (const r of lines || []) if (r && r.kind === 'factory-run') by.set(`${r.run}\u0000${r.feature}`, r);
  return [...by.values()];
}

const win = (r) => [Date.parse(r.ts_start), Date.parse(r.ts_end)];
const num = (n) => (Number.isFinite(n) ? n : 0);
const total = (t) => num(t.tokens?.in) + num(t.tokens?.out) + num(t.tokens?.cache_create) + num(t.tokens?.cache_read);

export function joinTokens(records, turns) {
  const out = (records || []).map((r) => ({ ...r, tokens_in: 0, tokens_out: 0, cache_create: 0, cache_read: 0, turns: 0, ambiguous_turns: 0, ambiguous_tokens: 0, status: 'ok' }));
  const ws = out.map(win);
  for (const t of turns || []) {
    const hits = [];
    out.forEach((r, i) => { const [a, b] = ws[i]; if (r.project === t.project && t.ts >= a && t.ts <= b) hits.push(r); });
    for (const r of hits) {
      r.tokens_in += num(t.tokens?.in); r.tokens_out += num(t.tokens?.out);
      r.cache_create += num(t.tokens?.cache_create); r.cache_read += num(t.tokens?.cache_read);
      r.turns++;
      if (hits.length > 1) { r.status = 'ambiguous'; r.ambiguous_turns++; r.ambiguous_tokens += total(t); }
    }
  }
  return out;
}

// Coverage per run. Run window = [min ts_start, max ts_end] over the run's records. Of the turns inside it (same project as
// the run's records), what share (by tokens, and by turns) falls inside at least one feature window. Each turn counts once.
export function coverage(records, turns) {
  const runs = new Map();
  for (const r of records || []) { const a = runs.get(r.run) || []; a.push(r); runs.set(r.run, a); }
  const out = [];
  for (const [run, rs] of runs) {
    const ws = rs.map((r) => ({ project: r.project, w: win(r) })).filter((x) => x.w.every(Number.isFinite));
    if (!ws.length) continue;
    const lo = Math.min(...ws.map((x) => x.w[0])); const hi = Math.max(...ws.map((x) => x.w[1]));
    const projects = new Set(ws.map((x) => x.project));
    const c = { run, turns_total: 0, turns_attributed: 0, tokens_total: 0, tokens_attributed: 0 };
    for (const t of turns || []) {
      if (!projects.has(t.project) || t.ts < lo || t.ts > hi) continue;
      const n = total(t);
      c.turns_total++; c.tokens_total += n;
      if (ws.some((x) => x.project === t.project && t.ts >= x.w[0] && t.ts <= x.w[1])) { c.turns_attributed++; c.tokens_attributed += n; }
    }
    out.push({ ...c, ratio_tokens: c.tokens_total ? c.tokens_attributed / c.tokens_total : null, ratio_turns: c.turns_total ? c.turns_attributed / c.turns_total : null }); // null: no turns in the window, nothing to attribute
  }
  return out;
}

// ---- Phase 4: per-stage attribution, joined by session id (Rulings 2-4) ----------------------------------------------------------

const FIX_BRIEFS = ['local_fix', 'antigaming_fix', 'ci_fix', 'symptom_fix'];
// Records keep the exact brief and the continue flag; reports group them (Ruling 2).
export function briefGroup(s) {
  if (!s || typeof s !== 'object') return null;
  if (s.continue === true) return 'continue';
  if (s.brief === 'build') return 'build';
  return FIX_BRIEFS.includes(s.brief) ? 'fix' : null;
}
const groupKey = (s) => (s.role === 'builder' ? (briefGroup(s) ? `builder/${briefGroup(s)}` : 'builder') : s.role);
// Records can be hand-edited (--dir mode reads the project tree): each count is clamped to [0, MAX_SAFE_INTEGER].
const cnt = (v) => (Number.isFinite(v) && v > 0 ? Math.min(v, Number.MAX_SAFE_INTEGER) : 0);
const recordedTokens = (s) => Math.min(Number.MAX_SAFE_INTEGER, Number.isFinite(s.tokens) ? cnt(s.tokens) : cnt(s.in) + cnt(s.out) + cnt(s.cache_create));
// The record's project hash and skill stamps ({name: {version, sha}}), re-validated: Task 3 refuses mixed projects and equal stamps.
const PROJECT = /^[0-9a-f]{6,64}$/;
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;
const SHA12 = /^[0-9a-f]{12}$/;
function stamps(v) {
  const out = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [name, st] of Object.entries(v).slice(0, 20)) {
    if (!SKILL_NAME.test(name) || !st || typeof st !== 'object' || typeof st.sha !== 'string' || !SHA12.test(st.sha)) continue;
    out[name] = { version: typeof st.version === 'string' && VERSION.test(st.version) ? st.version : null, sha: st.sha };
  }
  return out;
}
// The route string of a record: builder=<m|default>;author=<m|default>;evaluator=<m|default>. A record written by the driver since
// Task 9 fix round 1 carries `models`, the CONFIGURED model per role (verification.model.*), so the route is the same for every
// feature of one configuration (api-only features have no evaluator session; fallback_model changes what sessions ran on). Each value
// is re-validated here; a role with no valid model is `default`. An OLD record without the field falls back to the most frequent
// validated model per role over its sessions (tie: lexicographically smallest), as before; that guess can differ between features
// of one run, and `cost.mjs routes` refuses such a file. Metadata only: validated model names, never paths or text.
const ROUTE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}(?:\[[0-9a-z]{1,8}\])?$/;
// The record's end time for cost.mjs's attempt order: an ISO time string of at most 40 characters, normalised; anything else is null.
const isoOrNull = (v) => (typeof v === 'string' && v.length <= 40 && /^\d{4}-\d{2}-\d{2}T/.test(v) && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export function route(r) {
  const cfg = isPlain(r?.models) ? r.models : null;
  const parts = ['builder', 'author', 'evaluator'].map((role) => {
    if (cfg) { const v = Object.hasOwn(cfg, role) ? cfg[role] : null; return `${role}=${typeof v === 'string' && ROUTE_MODEL.test(v) ? v : 'default'}`; }
    const n = new Map();
    for (const s of sessionsOf(r)) if (s.role === role && typeof s.model === 'string' && ROUTE_MODEL.test(s.model)) n.set(s.model, (n.get(s.model) || 0) + 1);
    const best = [...n.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))[0];
    return `${role}=${best ? best[0] : 'default'}`;
  });
  return parts.join(';');
}
const zeroStages = () => Object.fromEntries(STAGES.map((k) => [k, 0]));
const addTo = (a, b) => { for (const k of STAGES) a[k] += b[k]; };
const sumStages = (s) => STAGES.reduce((t, k) => t + s[k], 0);
const sessionsOf = (r) => (Array.isArray(r?.sessions) ? r.sessions : []).filter((s) => s && typeof s === 'object' && ['builder', 'author', 'evaluator'].includes(s.role));

// Author sessions (Phase 4 fix wave I1). The author-usage file has no run id, so each session is charged to at most ONE record: over
// the given records (pass ALL records of the records file, before any --skills/--route cut), the record of the same feature whose
// window [ts_start, ts_end] holds the session's time; when windows of that feature overlap, the one that started last (ties: the
// earlier record in the list). A session outside every window of its feature (in practice every `factory scenarios` session before a
// run: the driver authors outside runs), or without a valid time, is returned in `unattributed` and reported by the caller, never
// dropped and never charged to a run it did not happen in. So authoring done once before a baseline and a candidate is charged to
// neither (the two sides stay comparable), and a re-authoring inside a candidate run is charged to that run only.
// sessionsOf(feature) -> [{id, at, tokens}]. Returns {byRecord: Map(record index -> sessions), unattributed: sessions}.
export function assignAuthorSessions(records, sessionsOf, features) {
  const byRecord = new Map(); const unattributed = [];
  const byFeature = new Map();
  (records || []).forEach((r, i) => {
    const a = Date.parse(r?.ts_start); const b = Date.parse(r?.ts_end);
    if (typeof r?.feature !== 'string' || !Number.isFinite(a) || !Number.isFinite(b)) return;
    if (!byFeature.has(r.feature)) byFeature.set(r.feature, []);
    byFeature.get(r.feature).push({ i, a, b });
  });
  for (const f of new Set(features || [])) {
    const list = byFeature.get(f) || [];
    for (const s of sessionsOf(f) || []) {
      const at = typeof s?.at === 'string' ? Date.parse(s.at) : NaN;
      let hit = null;
      if (Number.isFinite(at)) for (const x of list) if (at >= x.a && at <= x.b && (hit === null || x.a > hit.a)) hit = x;
      if (!hit) { unattributed.push(s); continue; }
      if (!byRecord.has(hit.i)) byRecord.set(hit.i, []);
      byRecord.get(hit.i).push(s);
    }
  }
  return { byRecord, unattributed };
}

// records: factory-run records (sessions may include author sessions {role:'author', id, tokens}). byId: session id -> {entries,
// subagents: [{entries}], folder} for every recorded id whose transcript was found (already deduped). windowTurns: usage turns of
// transcripts whose id is in no record, {id, folder, ts, tokens, cache_read}. A row's coverage is linked / (linked + unlinked +
// missing): unlinked turns are those inside its window in a folder where one of its ids was found (each turn goes to one feature,
// the one that started last), missing is the recorded tokens of sessions without a transcript plus the shortfall (recorded minus
// linked, short_ids) of sessions whose transcript holds fewer tokens than recorded. An id listed by several records is
// counted once, in the record that ended last; each of those rows counts it in shared_ids.
export function attributeFeatures(records, byId, windowTurns) {
  const recs = records || [];
  const end = (r) => { const t = Date.parse(r?.ts_end); return Number.isFinite(t) ? t : -Infinity; };
  const owner = new Map(); const holders = new Map();
  recs.forEach((r, i) => {
    for (const s of sessionsOf(r)) {
      if (typeof s.id !== 'string' || !s.id) continue;
      const h = holders.get(s.id) || new Set(); h.add(i); holders.set(s.id, h);
      const prev = owner.get(s.id);
      if (prev === undefined || end(r) >= end(recs[prev])) owner.set(s.id, i);
    }
  });
  const folders = recs.map(() => new Set());
  const rows = recs.map((r, i) => {
    const row = { run: r.run ?? null, feature: r.feature ?? null, ts_end: isoOrNull(r.ts_end), project: typeof r.project === 'string' && PROJECT.test(r.project) ? r.project : null, skills: stamps(r.skills), criteria_count: Number.isInteger(r.criteria_count) ? r.criteria_count : null, route: route(r), route_configured: isPlain(r?.models), verdict: r.verdict ?? null, outcome: r.outcome ?? null,
      tokens: 0, cache_read: 0, stages: zeroStages(), stage_models: {}, fix_split: zeroStages(), by_role_group: {}, linked_tokens: 0, unlinked_tokens: 0, missing_tokens: 0, missing_ids: 0, short_ids: 0, shared_ids: 0, coverage: null };
    const seen = new Set();
    for (const s of sessionsOf(r)) {
      const id = typeof s.id === 'string' && s.id ? s.id : null;
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
        if (holders.get(id).size > 1) { row.shared_ids++; if (owner.get(id) !== i) { const t = byId?.get(id); if (t) folders[i].add(t.folder); continue; } }
      }
      const key = groupKey(s);
      const t = id ? byId?.get(id) : null;
      if (!t) { const n = recordedTokens(s); row.missing_ids++; row.missing_tokens += n; (row.by_role_group[key] ||= []).push(n); continue; }
      folders[i].add(t.folder);
      const group = s.role === 'builder' ? briefGroup(s) : null;
      let total = 0;
      for (const p of [{ entries: t.entries, sub: null, subagent: false }, ...(Array.isArray(t.subagents) ? t.subagents : []).map((x) => ({ entries: x.entries, sub: subagentRole(x.entries), subagent: true }))]) {
        const st = zeroStages();
        for (const x of sessionTurns(p.entries, { role: s.role, group, subagentRole: p.sub, subagent: p.subagent })) {
          st[x.stage] += x.tokens;
          if (x.tokens > 0) { const m = (row.stage_models[x.stage] ||= {}); m[x.model] = (Object.hasOwn(m, x.model) ? m[x.model] : 0) + x.tokens; }
        }
        addTo(row.stages, st); total += sumStages(st);
        if (group === 'fix' || group === 'continue') addTo(row.fix_split, splitStages(p.entries, { subagentRole: p.sub, subagent: p.subagent }));
        for (const e of p.entries || []) if (e.usage) row.cache_read += cnt(e.usage.cacheRead);
      }
      // A transcript cut short (crash, truncation) links less than the driver recorded for the session: both are in + out + cache_create
      // of the same API usage, so the shortfall is counted as missing and coverage can only drop. More than recorded is kept as measured.
      const short = Math.max(0, recordedTokens(s) - total);
      if (short > 0) { row.short_ids++; row.missing_tokens += short; }
      row.linked_tokens += total; (row.by_role_group[key] ||= []).push(total + short);
    }
    return row;
  });
  const wins = recs.map((r) => [Date.parse(r?.ts_start), Date.parse(r?.ts_end)]);
  for (const w of windowTurns || []) {
    if (owner.has(w.id)) continue;
    let best = -1;
    recs.forEach((_, i) => { const [a, b] = wins[i]; if (folders[i].has(w.folder) && w.ts >= a && w.ts <= b && (best < 0 || a > wins[best][0])) best = i; });
    if (best >= 0) rows[best].unlinked_tokens += cnt(w.tokens);
  }
  for (const row of rows) {
    row.missing_tokens = Math.min(Number.MAX_SAFE_INTEGER, row.missing_tokens);
    row.tokens = Math.min(Number.MAX_SAFE_INTEGER, row.linked_tokens + row.missing_tokens);
    const d = row.linked_tokens + row.unlinked_tokens + row.missing_tokens;
    row.coverage = d > 0 ? row.linked_tokens / d : null;
  }
  return rows;
}

// Nearest rank: the smallest value with at least p of the values at or below it.
export function percentile(xs, p) {
  const v = (xs || []).filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.min(v.length, Math.max(1, Math.ceil(p * v.length - 1e-9))) - 1];
}
const dist = (xs) => ({ n: xs.length, median: percentile(xs, 0.5), p90: percentile(xs, 0.9) });

// role_group: per session (tokens of its transcript, or its recorded tokens when the transcript is missing). stage: per feature with
// linked tokens. coverage: the attribution rule (Global Constraints): at least 90% overall on at least 10 features.
export function stageSummary(rows) {
  const rs = rows || [];
  const groups = new Map();
  for (const r of rs) for (const [k, xs] of Object.entries(r.by_role_group || {})) groups.set(k, [...(groups.get(k) || []), ...xs]);
  const linked = rs.filter((r) => r.linked_tokens > 0);
  const counted = rs.filter((r) => r.coverage !== null && r.coverage !== undefined);
  const den = (r) => r.linked_tokens + r.unlinked_tokens + num(r.missing_tokens);
  const total = counted.reduce((t, r) => t + den(r), 0);
  const overall = total > 0 ? counted.reduce((t, r) => t + r.linked_tokens, 0) / total : null;
  return {
    role_group: [...groups.keys()].sort().map((key) => ({ key, ...dist(groups.get(key)) })),
    stage: STAGES.map((stage) => ({ stage, ...dist(linked.map((r) => r.stages[stage])) })),
    coverage: { features: counted.length, at_least_90: counted.filter((r) => r.coverage >= 0.9).length, overall, rule_met: counted.length >= 10 && overall !== null && overall >= 0.9 },
  };
}
