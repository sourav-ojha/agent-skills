// Per-stage token attribution for one factory session transcript (Phase 4, Ruling 4). Pure; no I/O.
// Tokens are in + out + cache_create, as the driver's budgets count them; cache_read is never part of a stage.
export const STAGES = ['orient', 'build', 'check', 'test', 'review', 'fix', 'author', 'evaluator'];

// The class of a shell command, decided in memory; the command text itself is never kept. Only a command position counts: quoted text
// is blanked, the command is split into shell segments (; && || | & and newlines), and each segment loses its prefixes (subshell and
// group openers, do/then/else, VAR=value, sudo/time/timeout N/env/nice/command/exec, npx/bunx/dlx with their options, a
// node_modules/.bin/ path). A package-manager head skips its options (--filter X, -C dir, --prefix dir, -w pkg, workspace X) and is
// read as a script (test, typecheck, lint, build; `run` optional except build under npm) or, for exec/dlx and pnpm/yarn/bun bins, as a
// binary. First match in the order test, typecheck, lint, build.
const ORDER = ['test', 'typecheck', 'lint', 'build'];
const BIN = [
  ['test', /^(?:node\b.*?(?:\s--test\b|run-tests)|(?:jest|vitest|mocha|pytest)\b|playwright\s+test\b|python3?\s+-m\s+pytest\b|go\s+test\b|cargo\s+test\b|\S*run-tests\b)/],
  ['typecheck', /^(?:vue-)?tsc\b/],
  ['lint', /^eslint\b/],
];
const PREFIX = [
  /^[({!]\s*/, /^(?:do|then|else)\s+/,
  /^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/,
  /^(?:sudo|time|env|nice|command|exec)(?:\s+-\S+(?:\s+\d+)?)*\s+/, /^timeout(?:\s+-\S+)*\s+\S+\s+/,
  /^(?:npx|bunx|pnpm\s+dlx|yarn\s+dlx)(?:\s+(?:(?:-p|--package)\s+\S+|-\S+))*\s+/,
  /^(?:\S*\/)?node_modules\/\.bin\//,
];
const PM_VALUE = new Set(['--filter', '-F', '-C', '--dir', '--prefix', '-w', '--workspace', '--cwd']);
const script = (name, viaRun, pm) => {
  const n = String(name).split(':')[0];
  if (n === 'test' || (n === 't' && !viaRun)) return 'test';
  if (n === 'typecheck' || n === 'lint') return n;
  if (n === 'build' && (viaRun || pm !== 'npm')) return 'build';
  return null;
};
function classifyHead(h, depth = 0) {
  let prev;
  do { prev = h; for (const re of PREFIX) h = h.replace(re, ''); } while (h !== prev);
  h = h.replace(/[)}]+\s*$/, '').trim();
  const pm = h.match(/^(npm|pnpm|yarn|bun)\b/);
  if (!pm) { for (const [cls, re] of BIN) if (re.test(h)) return cls; return null; }
  const w = h.split(/\s+/).slice(1);
  let i = 0;
  while (i < w.length) {
    if (w[i] === 'workspace') i += 2;
    else if (w[i].startsWith('-')) i += PM_VALUE.has(w[i]) ? 2 : 1;
    else break;
  }
  if (i >= w.length || depth > 2) return null;
  if (w[i] === 'exec' || w[i] === 'dlx' || w[i] === 'x') return classifyHead(w.slice(i + 1).join(' '), depth + 1);
  if (w[i] === 'run' || w[i] === 'run-script') return i + 1 < w.length ? script(w[i + 1], true, pm[1]) : null;
  const sc = script(w[i], false, pm[1]);
  if (sc) return sc;
  return pm[1] === 'npm' ? null : classifyHead(w.slice(i).join(' '), depth + 1);
}
export function classifyCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd) return null;
  const found = new Set(cmd.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""').split(/&&|\|\||[;|&\n]/).map((seg) => classifyHead(seg.trim())));
  return ORDER.find((c) => found.has(c)) ?? null;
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

// Same pattern as transcripts.mjs and the driver's run records: a model name outside it is never carried (it becomes 'unknown').
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}(?:\[[0-9a-z]{1,8}\])?$/;
export const UNKNOWN_MODEL = 'unknown';
const modelOf = (m) => (typeof m === 'string' && MODEL.test(m) ? m : UNKNOWN_MODEL);

// A turn is one assistant message: its tool entries, then its usage entry (parseSession order). Tool results are user lines.
// The turn carries its message's model (null when the transcript has none).
function turns(entries) {
  const out = []; let tools = [];
  for (const e of entries || []) {
    if (e.usage) { out.push({ tools, tokens: turnTokens(e.usage), model: modelOf(e.model) }); tools = []; } else if (e.tool || e.read) tools.push(e);
  }
  return out;
}
const fold = (list) => { const s = zero(); for (const t of list) s[t.stage] += t.tokens; return s; };

// Builder heuristics on one transcript: check (a test, lint, typecheck or build command), orient (main thread only, before the first
// write), build (the rest). A subagent that read a known implementer role file goes whole to that role's stage; any other subagent turn
// is check or build. splitTurns lists [{stage, tokens, model}] per turn; splitStages folds it.
function splitTurns(entries, { subagentRole: role = null, subagent = false } = {}) {
  const ts = turns(entries);
  if (role && ROLE_STAGE[role]) return ts.map((t) => ({ stage: ROLE_STAGE[role], tokens: t.tokens, model: t.model }));
  let wrote = false;
  return ts.map((t) => {
    const writes = t.tools.some((e) => e.wrote);
    let stage;
    if (t.tools.some((e) => e.tool === 'Bash' && e.check)) stage = 'check';
    else if (!subagent && !wrote && !writes) stage = 'orient';
    else stage = 'build';
    if (writes) wrote = true;
    return { stage, tokens: t.tokens, model: t.model };
  });
}
export const splitStages = (entries, opts) => fold(splitTurns(entries, opts));

// Stages of one session (or one of its subagents). Author and evaluator sessions are whole stages; a builder session of the fix or
// continue group is stage `fix` overall (its sub-split comes from splitStages); any other builder session is split.
// sessionTurns keeps the model of every turn: [{stage, tokens, model}].
export function sessionTurns(entries, { role, group = null, subagentRole: sub = null, subagent = false } = {}) {
  if (role === 'author' || role === 'evaluator') return turns(entries).map((t) => ({ stage: role, tokens: t.tokens, model: t.model }));
  const split = splitTurns(entries, { subagentRole: sub, subagent });
  return group === 'fix' || group === 'continue' ? split.map((t) => ({ ...t, stage: 'fix' })) : split;
}
export const sessionStages = (entries, opts) => fold(sessionTurns(entries, opts));
