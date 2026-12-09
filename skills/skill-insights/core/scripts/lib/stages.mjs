// Per-stage token attribution for one factory session transcript (Phase 4, Ruling 4). Pure; no I/O.
// Tokens are in + out + cache_create, as the driver's budgets count them; cache_read is never part of a stage.
export const STAGES = ['orient', 'build', 'check', 'test', 'review', 'fix', 'author', 'evaluator'];

// The class of a shell command, decided in memory; the command text itself is never kept. Only a command position counts: the start
// of a shell segment (split on ; && || | & and newlines), after any VAR=value prefixes and npx/bunx/pnpm exec. Quoted text is blanked
// first, so `echo "npm test"` or `git commit -m "fix lint"` is not a check. First match in the order test, typecheck, lint, build.
const PM = '(?:npm|pnpm|yarn|bun)';
const HEADS = [
  ['test', new RegExp(`^(?:${PM}\\s+(?:run\\s+)?test\\b|node\\b.*?(?:\\s--test\\b|run-tests)|(?:jest|vitest|mocha|pytest)\\b|python3?\\s+-m\\s+pytest\\b|go\\s+test\\b|cargo\\s+test\\b|\\S*run-tests\\b)`)],
  ['typecheck', new RegExp(`^(?:(?:vue-)?tsc\\b|${PM}\\s+(?:run\\s+)?typecheck\\b)`)],
  ['lint', new RegExp(`^(?:eslint\\b|${PM}\\s+(?:run\\s+)?lint\\b)`)],
  ['build', /^(?:npm|pnpm|yarn)\s+run\s+build\b/],
];
const heads = (cmd) => cmd.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""').split(/&&|\|\||[;|&\n]/)
  .map((seg) => seg.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*/, '').replace(/^(?:npx|bunx|pnpm\s+exec|pnpm\s+dlx|yarn\s+dlx)\s+(?:-\S+\s+)*/, ''));
export function classifyCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd) return null;
  const hs = heads(cmd);
  for (const [cls, re] of HEADS) if (hs.some((h) => re.test(h))) return cls;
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

// Builder heuristics on one transcript: check (a test, lint, typecheck or build command), orient (main thread only, before the first
// write), build (the rest). A subagent that read a known implementer role file goes whole to that role's stage; any other subagent turn
// is check or build.
export function splitStages(entries, { subagentRole: role = null, subagent = false } = {}) {
  const s = zero();
  const ts = turns(entries);
  if (role && ROLE_STAGE[role]) { s[ROLE_STAGE[role]] = ts.reduce((t, x) => t + x.tokens, 0); return s; }
  let wrote = false;
  for (const t of ts) {
    const writes = t.tools.some((e) => e.wrote);
    if (t.tools.some((e) => e.tool === 'Bash' && e.check)) s.check += t.tokens;
    else if (!subagent && !wrote && !writes) s.orient += t.tokens;
    else s.build += t.tokens;
    if (writes) wrote = true;
  }
  return s;
}

// Stages of one session (or one of its subagents). Author and evaluator sessions are whole stages; a builder session of the fix or
// continue group is stage `fix` overall (its sub-split comes from splitStages); any other builder session is split.
export function sessionStages(entries, { role, group = null, subagentRole: sub = null, subagent = false } = {}) {
  if (role === 'author' || role === 'evaluator') { const s = zero(); s[role] = turns(entries).reduce((t, x) => t + x.tokens, 0); return s; }
  const split = splitStages(entries, { subagentRole: sub, subagent });
  if (group !== 'fix' && group !== 'continue') return split;
  const s = zero(); s.fix = STAGES.reduce((t, k) => t + split[k], 0); return s;
}
