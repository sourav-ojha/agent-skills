// Per-stage token attribution for one factory session transcript (Phase 4, Ruling 4). Pure; no I/O.
// Tokens are in + out + cache_create, as the driver's budgets count them; cache_read is never part of a stage.
export const STAGES = ['orient', 'build', 'check', 'test', 'review', 'fix', 'author', 'evaluator'];

// The class of a shell command, decided in memory; the command text itself is never kept. First match in this order.
const CLASSES = [
  ['test', /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|\bnode\s+--test\b|\b(?:jest|vitest|mocha|pytest)\b|\bgo\s+test\b|\bcargo\s+test\b|\brun-tests\b/],
  ['typecheck', /\btsc\b|typecheck/],
  ['lint', /\beslint\b|\blint\b/],
  ['build', /\b(?:npm|pnpm|yarn)\s+run\s+build\b/],
];
export function classifyCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd) return null;
  for (const [cls, re] of CLASSES) if (re.test(cmd)) return cls;
  return null;
}

// The implementer role a subagent works as: the first role file it reads (skills/implementer/core/roles/<role>.md).
const ROLE_FILE = /\/implementer\/core\/roles\/([a-z-]+)\.md$/;
export function subagentRole(entries) {
  for (const e of entries || []) {
    const m = typeof e?.read?.file === 'string' ? e.read.file.match(ROLE_FILE) : null;
    if (m) return m[1];
  }
  return null;
}
const ROLE_STAGE = { qa: 'test', reviewer: 'review', security: 'review', database: 'review', architect: 'build', 'software-engineer': 'build' };

const num = (n) => (Number.isFinite(n) && n > 0 ? n : 0);
export const turnTokens = (u) => num(u?.in) + num(u?.out) + num(u?.cacheWrite);
const zero = () => Object.fromEntries(STAGES.map((s) => [s, 0]));

// A turn is one assistant message: its tool entries, then its usage entry (parseSession order). Tool results are user lines.
function turns(entries) {
  const out = []; let tools = [];
  for (const e of entries || []) {
    if (e.usage) { out.push({ tools, tokens: turnTokens(e.usage) }); tools = []; } else if (e.tool || e.read) tools.push(e);
  }
  return out;
}

// Builder heuristics on one transcript: check (a test, lint, typecheck or build command), orient (before the first write), build (the rest).
// A subagent that read a known implementer role file goes whole to that role's stage.
export function splitStages(entries, { subagentRole: role = null } = {}) {
  const s = zero();
  const ts = turns(entries);
  if (role && ROLE_STAGE[role]) { s[ROLE_STAGE[role]] = ts.reduce((t, x) => t + x.tokens, 0); return s; }
  let wrote = false;
  for (const t of ts) {
    const writes = t.tools.some((e) => e.wrote);
    if (t.tools.some((e) => e.tool === 'Bash' && e.check)) s.check += t.tokens;
    else if (!wrote && !writes) s.orient += t.tokens;
    else s.build += t.tokens;
    if (writes) wrote = true;
  }
  return s;
}

// Stages of one session (or one of its subagents). Author and evaluator sessions are whole stages; a builder session of the fix or
// continue group is stage `fix` overall (its sub-split comes from splitStages); any other builder session is split.
export function sessionStages(entries, { role, group = null, subagentRole: sub = null } = {}) {
  if (role === 'author' || role === 'evaluator') { const s = zero(); s[role] = turns(entries).reduce((t, x) => t + x.tokens, 0); return s; }
  const split = splitStages(entries, { subagentRole: sub });
  if (group !== 'fix' && group !== 'continue') return split;
  const s = zero(); s.fix = STAGES.reduce((t, k) => t + split[k], 0); return s;
}
