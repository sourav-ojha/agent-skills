// Factory run records: one metadata-only JSON line per feature outcome, in <project>/.skill-runs/factory-runs.jsonl.
// No prompts, code, paths or command output. Records carry kind "factory-run" and no "event" key, so skill-insights'
// skill-event export ignores them. The no-follow append is copied from runlog.mjs (which must stay byte-identical across skills).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { tokensOf } from './usage.mjs';
import { BRIEFS } from './driver.mjs';
import { SCEN_ID } from './scenarios.mjs';

// The hash skill-insights computes from a transcript folder name (the project path with non-alphanumerics as "-").
export const projectHash = (absPath) => crypto.createHash('sha1').update(String(absPath).replace(/[^A-Za-z0-9]/g, '-')).digest('hex').slice(0, 6);

// The code a stamp covers besides SKILL.md: the regular files under core/ and references/, as sorted "path NUL sha256" lines.
// Left out: directories named node_modules, .git, tests, test, __tests__; *.test.* / *.spec.* files; .DS_Store; symlinks (never
// followed) and anything that is not a regular file. A file over STAMP_FILE_MAX is entered by path and size only; at most
// STAMP_MAX_FILES files are read (the rest by path only). Paths use "/" and are sorted by code unit, so the digest does not depend on
// the file system's listing order or the checkout location.
const STAMP_TREES = ['core', 'references'];
const STAMP_SKIP_DIRS = new Set(['node_modules', '.git', 'tests', 'test', '__tests__']);
const STAMP_SKIP_FILE = /(?:^\.DS_Store$|\.(?:test|spec)\.[cm]?[jt]sx?$)/;
const STAMP_FILE_MAX = 4 * 1024 * 1024;
const STAMP_MAX_FILES = 5000;
const STAMP_MAX_DEPTH = 12;
export function treeDigest(skillDir) {
  const files = [];
  const walk = (abs, rel, depth) => {
    if (depth > STAMP_MAX_DEPTH) return;
    let ents;
    try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { if (!STAMP_SKIP_DIRS.has(e.name)) walk(path.join(abs, e.name), r, depth + 1); } else if (e.isFile() && !STAMP_SKIP_FILE.test(e.name)) files.push(r);
    }
  };
  for (const t of STAMP_TREES) {
    const abs = path.join(skillDir, t);
    try { const st = fs.lstatSync(abs); if (!st.isDirectory()) continue; } catch { continue; }
    walk(abs, t, 0);
  }
  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const h = crypto.createHash('sha256');
  files.forEach((rel, i) => {
    let entry = 'unreadable';
    try {
      const abs = path.join(skillDir, ...rel.split('/'));
      const st = fs.lstatSync(abs);
      if (!st.isFile()) entry = 'not-a-file';
      else if (i >= STAMP_MAX_FILES || st.size > STAMP_FILE_MAX) entry = `size:${st.size}`;
      else entry = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    } catch { /* stays 'unreadable' */ }
    h.update(`${rel}\u0000${entry}\n`);
  });
  return h.digest('hex');
}

// metadata.version from SKILL.md frontmatter, plus a sha256 prefix over SKILL.md AND the code tree (treeDigest): a change to core/ or
// references/ gives a new stamp even when SKILL.md is untouched (the version string alone does not change between edits). The stored
// shape is unchanged: {version, sha} with a 12-hex sha. Stamps written before this change hashed SKILL.md only; they still differ.
export function skillStamp(skillDir) {
  const text = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
  const fm = text.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---\n/);
  let version = null;
  if (fm) {
    let inMeta = false;
    for (const line of fm[1].split('\n')) {
      if (/^metadata:\s*$/.test(line)) { inMeta = true; continue; }
      if (inMeta && /^\S/.test(line)) inMeta = false;
      const m = inMeta && line.match(/^\s+version:\s*["']?([^"'\s]+)["']?\s*$/);
      if (m) { version = m[1].slice(0, 40); break; }
    }
  }
  const sha = crypto.createHash('sha256').update('skill-stamp v2\n').update(text).update('\u0000').update(treeDigest(skillDir)).digest('hex').slice(0, 12);
  return { version, sha };
}

// delivery-orchestrator and implementer stamps; a skill that cannot be found or read is left out.
export function skillStamps(selfDir) {
  const out = {};
  for (const [name, dir] of [['delivery-orchestrator', selfDir], ['implementer', path.join(path.dirname(selfDir), 'implementer')]]) {
    try { out[name] = skillStamp(dir); } catch { /* not installed beside this skill */ }
  }
  return out;
}

const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
function appendNoFollow(file, text, onlyIfNew) {
  const F = fs.constants;
  const flags = F.O_WRONLY | F.O_CREAT | (onlyIfNew ? F.O_EXCL : F.O_APPEND) | (F.O_NOFOLLOW || 0);
  let fd;
  try { fd = fs.openSync(file, flags, 0o600); } catch (e) { if (onlyIfNew && e.code === 'EEXIST') return; throw e; }
  try { fs.writeSync(fd, text); } finally { fs.closeSync(fd); }
}

// Records are written even with SKILL_RUNLOG=off: they are a separate store from the runlog.
// A crash after the queue rename but before the flush loses that record by design (no phantom records for unsaved state).
// Never throws, never writes through a symlink.
export function appendRecord(root, rec) {
  try {
    const d = path.join(path.resolve(root), '.skill-runs');
    const plainDir = () => { const st = fs.lstatSync(d); return st.isDirectory() && !st.isSymbolicLink(); };
    if (fs.existsSync(d) || isLink(d)) { if (!plainDir()) return; } else { fs.mkdirSync(d, { recursive: true }); if (!plainDir()) return; }
    appendNoFollow(path.join(d, '.gitignore'), '*\n', true);
    appendNoFollow(path.join(d, 'factory-runs.jsonl'), JSON.stringify(rec) + '\n', false);
  } catch { /* records must never break a run */ }
}

// Driver mode: append to an explicit file (FACTORY_HOME/records/<repo-key>.jsonl). The parent is a private directory (0700) that is
// not a symlink and is owned by this user; the file is opened O_NOFOLLOW. Never throws; returns whether the record was written.
export function appendRecordTo(file, rec) {
  try {
    const f = path.resolve(file), d = path.dirname(f);
    if (!fs.existsSync(d) && !isLink(d)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(d);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o077) !== 0) fs.chmodSync(d, 0o700);
    if (isLink(f)) return false;
    appendNoFollow(f, JSON.stringify(rec) + '\n', false);
    return true;
  } catch { return false; }
}

// Last record per (run, feature); a feature can have several (awaiting_human, then merged).
export function latestPerFeature(lines) {
  const by = new Map();
  for (const r of lines || []) if (r && r.kind === 'factory-run') by.set(`${r.run}\u0000${r.feature}`, r);
  return [...by.values()];
}

// A reason is kept as a short category: cut at the first ':' (what follows may be command output or agent free text), 80 characters, no URL or path.
const scrub = (s) => (s == null ? null : String(s).split(':')[0].replace(/https?:\/\/\S+/gi, '<url>').replace(/(?:[A-Za-z]:\\|\/)(?:[\w.@~+-]+[\\/])+[\w.@~+-]*/g, '<path>').replace(/\s+/g, ' ').trim().slice(0, 80));

// Verification fields the factory driver sets on the queue feature (P1.4 Run record). IDs and counts only: every value is
// re-validated here because the queue is state, so a malformed or forged entry is dropped rather than copied into a record.
const count = (v) => (Number.isInteger(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER ? v : 0);
const SHA = /^[0-9a-f]{40}$/;
const CRIT = /^(AC|EC|ER)-[1-9]\d{0,3}$/;
const GID = /^G[1-7]$/;
const SESSION_ID = /^[A-Za-z0-9-]{1,128}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}(?:\[[0-9a-z]{1,8}\])?$/;
const ROLES = ['builder', 'author', 'evaluator'];
const idList = (v, re, max) => (Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === 'string' && re.test(x)))].sort().slice(0, max) : []);
// U32: a ui verification can add 40 sessions, so a record keeps up to 1000.
const MAX_SESSIONS = 1000;
const session = (s) => (s && typeof s === 'object' && ROLES.includes(s.role) ? {
  role: s.role, id: typeof s.id === 'string' && SESSION_ID.test(s.id) ? s.id : null,
  in: count(s.in), out: count(s.out), cache_create: count(s.cache_create), cache_read: count(s.cache_read), turns: count(s.turns),
  // Phase 4 attribution: each field is checked on its own; one that fails is dropped and the session stays.
  ...(s.role === 'builder' && typeof s.brief === 'string' && BRIEFS.includes(s.brief) ? { brief: s.brief } : {}),
  ...(s.role === 'builder' && typeof s.continue === 'boolean' ? { continue: s.continue } : {}),
  ...(typeof s.model === 'string' && MODEL.test(s.model) ? { model: s.model } : {}),
  ...(s.role === 'evaluator' && typeof s.scenario === 'string' && SCEN_ID.test(s.scenario) ? { scenario: s.scenario } : {}),
} : null);
// The CONFIGURED per-role models (verification.model.builder|author|evaluator of the run's policy), each kept only when it passes the
// MODEL pattern. It is what the run was told to use, not what a session reported (fallback_model, a missing evaluator session or a CLI
// default would change that), so it is the route a comparison can rely on. {} when nothing valid is configured.
export function configuredModels(q) {
  const m = q && typeof q === 'object' ? q.policy?.verification?.model : null;
  const out = {};
  if (m && typeof m === 'object' && !Array.isArray(m)) for (const role of ROLES) { const v = Object.hasOwn(m, role) ? m[role] : null; if (typeof v === 'string' && MODEL.test(v)) out[role] = v; }
  return out;
}
export function verificationFields(f, author = null) {
  return {
    verify_runs: count(f.verify_runs), verify_ms: count(f.verify_ms),
    verdict: f.verdict === 'pass' || f.verdict === 'fail' ? f.verdict : null,
    verdict_sha: typeof f.verdict_sha === 'string' && SHA.test(f.verdict_sha) ? f.verdict_sha : null,
    gap_criteria: idList(f.gap_criteria, CRIT, 200), antigaming: idList(f.antigaming, GID, 7),
    override_note: typeof f.override_note === 'string' && f.override_note.length > 0,
    sessions: (Array.isArray(f.sessions) ? f.sessions.slice(0, MAX_SESSIONS) : []).map(session).filter(Boolean),
    ...uiFields(f, author),
  };
}

// Phase 1b (U32, U49): counts only. `author` is the feature's author-usage sum (readAuthorUsage), passed by the driver-mode writer;
// verify_tokens is tokensOf over the evaluator sessions plus the author tokens. Without it (a record built from the queue alone)
// author_tokens is null unless the feature holds author sessions.
function uiFields(f, author) {
  const ss = (Array.isArray(f.sessions) ? f.sessions.slice(0, MAX_SESSIONS) : []).map(session).filter(Boolean);
  const sum = (role) => ss.filter((x) => x.role === role).reduce((n, x) => n + tokensOf(x), 0);
  const fromRecords = author ? tokensOf({ in: count(author.in), out: count(author.out), cache_create: count(author.cache_create) }) : 0;
  const authors = author ? true : ss.some((x) => x.role === 'author');
  return {
    verify_tokens: sum('evaluator') + (authors ? sum('author') + fromRecords : 0), author_tokens: authors ? sum('author') + fromRecords : null,
    flaky_count: count(f.flaky_count), evaluator_faults: count(f.evaluator_faults), evaluator_holds: count(f.evaluator_holds),
    steered_runs: count(f.steered_runs), evidence_rejected: count(f.evidence_rejected),
  };
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
// Per-role sums from the sessions (already validated), the budget hit, the interruptions and whether the person stopped the feature.
const INT_KIND = /^[a-z_]{1,32}$/;
const STEP = /^[a-z_]{1,32}$/;
export function usageFields(f) {
  const tokens = {}, turns = {}, cost = {};
  let anyCost = false;
  for (const x of verificationFields(f).sessions) {
    tokens[x.role] = (tokens[x.role] || 0) + x.in + x.out + x.cache_create + x.cache_read;
    turns[x.role] = (turns[x.role] || 0) + x.turns;
  }
  const raw = (Array.isArray(f.sessions) ? f.sessions.slice(0, MAX_SESSIONS) : []).filter((s) => s && typeof s === 'object' && ROLES.includes(s.role));
  for (const s of raw) { const c = num(s.cost_usd); if (c !== null) { cost[s.role] = Math.round(((cost[s.role] || 0) + c) * 1e6) / 1e6; anyCost = true; } }
  const ints = (Array.isArray(f.interruptions) ? f.interruptions.slice(0, 100) : []).filter((x) => x && typeof x === 'object' && typeof x.kind === 'string' && INT_KIND.test(x.kind)).map((x) => ({
    kind: x.kind, step: typeof x.step === 'string' && STEP.test(x.step) ? x.step : null, minutes_waited: count(x.minutes_waited),
    method: typeof x.method === 'string' && STEP.test(x.method) ? x.method : null,
  }));
  const latest = ints.at(-1)?.kind ?? (typeof f.interrupted?.kind === 'string' ? f.interrupted.kind : null);
  const out = {
    tokens_by_role: tokens, turns_by_role: turns,
    budget_hit: !!(f.budget_hit === true || f.budget_hold || f.hold_kind === 'budget' || ints.some((x) => x.kind === 'budget' || x.kind === 'day_budget') || f.interrupted?.kind === 'budget'),
    interruptions: ints, stopped_by_user: f.stopped_by_user === true || latest === 'stop' || f.interrupted?.kind === 'stop',
  };
  if (anyCost) out.cost_usd_by_role = cost;
  return out;
}

export function buildRecord({ q, f, run, project, skills, now = Date.now(), author = null }) {
  const start = f.ts_start ? Date.parse(f.ts_start) : NaN;
  return {
    kind: 'factory-run', run, feature: f.id, tier: f.tier ?? null, outcome: f.state, reason: scrub(f.reason),
    ts_start: f.ts_start ?? null, ts_end: new Date(now).toISOString(), wall_ms: Number.isFinite(start) ? Math.max(0, now - start) : null,
    fix_rounds: f.fix_rounds ?? 0, ci_runs: f.ci_runs ?? 0, ci_wait_ms: f.ci_wait_ms ?? 0,
    pr: f.pr?.number ?? null, base_sha: f.base_sha ?? null, merge_sha: f.merged_sha ?? null,
    readiness_level: q.readiness_level ?? null, criteria_count: Number.isInteger(f.criteria_count) && f.criteria_count >= 0 && f.criteria_count <= 1000 ? f.criteria_count : null, skills, project, models: configuredModels(q),
    ...verificationFields(f, author), ...usageFields(f),
  };
}
