// UI evaluator: constants, errors and the pure checks that decide whether a browser session earned its verdict.
// Everything here works on driver-owned records (the tap log, the captured snapshots, the evidence files, the stream's tool names),
// never on what the model says it did. No browser, no model calls, no network. Zero dependencies.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { STATE_TOOLS, TAP_TOOLS, EVIDENCE_NAME, CALL_REFUSALS, WHY_SERVER_REQUEST, PROTOCOL_WHY, PGID_FILE, readTapLog } from './tap.mjs';
import { renderPrompt, TAP_ENTRY } from './sessions.mjs';
import { registerCleanup } from './proc.mjs';

const MIB = 1048576;

export const UI_FAMILIES = Object.freeze(['setup', 'navigate', 'action', 'content', 'error']);
export const UI_VIEWPORTS = Object.freeze({ desktop: Object.freeze([1280, 800]), mobile: Object.freeze([390, 844]) });
export const REQUIRED_TOOLS = Object.freeze(['browser_navigate', 'browser_snapshot', 'browser_take_screenshot', 'browser_close']);

// One place for every size and count the UI path enforces (Tasks 5 and 7 import these).
export const UI_LIMITS = Object.freeze({
  setupMin: 0, setupMax: 20, stepsMin: 1, stepsMax: 20, expectMin: 1, expectMax: 10,
  entryChars: 500, scenarioBytes: 8192, scenariosPerFeature: 10, pathChars: 256,
  replyBytes: 64 * 1024, quoteMin: 4, quoteMax: 120,
  clientMsg: MIB, serverResult: 8 * MIB, toModel: 256 * 1024, capture: MIB, logCalls: 10000,
  pngBytes: 10 * MIB, pngMinPx: 1, pngMaxPx: 8192,
});

export const EVALUATOR_FAULTS = Object.freeze([
  'session_failed', 'timeout', 'max_turns', 'no_result',
  'malformed_reply', 'no_navigation',
  'tool_surface', 'foreign_tool', 'stream_mismatch', 'stream_truncated',
  'evidence_missing', 'evidence_untracked', 'evidence_bad_file', 'content_unmatched',
]);

export class EvaluatorFault extends Error {
  constructor(reason) { super(`evaluator fault: ${reason}`); this.name = 'EvaluatorFault'; this.reason = reason; }
}
export class VerifyInterrupted extends Error {
  constructor({ kind, limit, resetAt, scope, dim, used, cap } = {}) {
    super(`verification interrupted: ${kind}`);
    this.name = 'VerifyInterrupted';
    Object.assign(this, { kind, limit, resetAt, scope, dim, used, cap });
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// The host's spelling of a browser tool name (for example a server prefix) is an adapter concern: callers pass `prefix`,
// default '' (bare tool names). This module never names a host.
export const allowedToolNames = (prefix = '') => TAP_TOOLS.map((t) => prefix + t);

// U42: the init event must show exactly the browser server and a subset of its allowlisted tools.
export function checkToolSurface(init, prefix = '') {
  const ALLOWED_FULL = allowedToolNames(prefix);
  const bad = { ok: false, reason: 'tool_surface' };
  if (!isObj(init)) return bad;
  const servers = init.mcpServers ?? init.mcp_servers;
  if (!Array.isArray(servers) || servers.length !== 1) return bad;
  const s = servers[0];
  if (!isObj(s) || s.name !== 'browser' || s.status !== 'connected') return bad;
  if (!Array.isArray(init.tools) || init.tools.length === 0) return bad;
  if (!init.tools.every((t) => typeof t === 'string' && ALLOWED_FULL.includes(t))) return bad;
  if (!REQUIRED_TOOLS.every((t) => init.tools.includes(prefix + t))) return bad;
  return { ok: true };
}

// tools: { uses: [tool_use names], truncated } or just the array of names.
export function classifyStream(tools, allowed = allowedToolNames()) {
  const uses = Array.isArray(tools) ? tools : Array.isArray(tools?.uses) ? tools.uses : [];
  if (uses.some((n) => typeof n !== 'string' || !allowed.includes(n))) return { ok: false, reason: 'foreign_tool' };
  if (!Array.isArray(tools) && tools?.truncated) return { ok: false, reason: 'stream_truncated' };
  return { ok: true };
}

const REF = /^[A-Za-z0-9_-]{1,32}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
// Code points that show: not whitespace (JS \s covers NBSP and U+3000), not a control, format (zero-width, BOM, soft hyphen) or separator.
const VISIBLE = /[^\s\p{Cc}\p{Cf}\p{Z}]/gu;
const norm = (s) => s.replace(/\s+/g, ' ').trim();
// U19/U40: 4 to 120 characters of page text. At least quoteMin of them must be visible, so a blank quote cannot match everything,
// and a quote naming a snapshot ref marker is not page text.
const validQuote = (q) => {
  if (typeof q !== 'string' || CONTROL.test(q) || q.includes('[ref=')) return false;
  const n = [...q].length;
  if (n < UI_LIMITS.quoteMin || n > UI_LIMITS.quoteMax) return false;
  return (q.match(VISIBLE)?.length ?? 0) >= UI_LIMITS.quoteMin && [...norm(q)].length >= UI_LIMITS.quoteMin;
};
const ENTRY_KEYS = ['n', 'status', 'evidence', 'ref', 'quote'];

// U19. expectCount: the scenario's expectation count. kinds (optional): per-expectation 'presence' | 'absent', which makes the
// ref/quote rule exact (presence needs both, absence neither); without it a pass entry carries both or neither.
export function parseEvaluatorReply(text, expectCount, kinds) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > UI_LIMITS.replyBytes) return null;
  let body = text.trim();
  const fence = /^```(?:json)?[ \t]*\n([\s\S]*?)\n?```$/.exec(body);
  if (fence) body = fence[1].trim();
  let r;
  try { r = JSON.parse(body); } catch {
    // Slice 0: in about 1 session in 10 the model writes one short sentence ("Finishing up: ...") before the object, even when told
    // not to. Accepted only as: at most 500 characters with no brace, bracket or backtick, a blank line, then the object
    // alone to the end. The reply is never forwarded, and a pass still has to meet every evidence rule.
    const m = /^([^{}`[\]]{1,500})\n\s*\n(\{[\s\S]*\})$/.exec(body);
    if (!m) return null;
    try { r = JSON.parse(m[2]); } catch { return null; }
  }
  if (!isObj(r) || Object.keys(r).sort().join() !== 'expect,family,status' || !Array.isArray(r.expect)) return null;
  if (r.status === 'blocked') return (r.family === 'setup' || r.family === 'navigate') && r.expect.length === 0 ? r : null;
  if (r.status !== 'pass' && r.status !== 'fail') return null;
  if (r.status === 'pass' ? r.family !== null : !UI_FAMILIES.includes(r.family)) return null;
  if (!Number.isInteger(expectCount) || r.expect.length !== expectCount) return null;
  let anyFail = false;
  for (let i = 0; i < r.expect.length; i++) {
    const e = r.expect[i];
    if (!isObj(e) || !Object.keys(e).every((k) => ENTRY_KEYS.includes(k))) return null;
    // Slice 0: an honest fail entry often has no `evidence` at all (a stub page gave nothing to screenshot). It reads as []: a fail
    // entry can never make a pass, and refusing it turned a builder's broken page into an evaluator fault (a hold, not a fail).
    if (e.status === 'fail' && e.evidence === undefined) e.evidence = [];
    if (e.n !== i + 1 || (e.status !== 'pass' && e.status !== 'fail') || !Array.isArray(e.evidence)) return null;
    const file = `expect-${e.n}.png`;
    if (e.evidence.some((f) => f !== file) || e.evidence.length > 1) return null;
    if (e.ref !== undefined && (typeof e.ref !== 'string' || !REF.test(e.ref))) return null;
    if (e.quote !== undefined && !validQuote(e.quote)) return null;
    if (e.status === 'fail') { anyFail = true; continue; }
    if (r.status === 'pass' && e.evidence.length !== 1) return null;
    const hasRef = e.ref !== undefined, hasQuote = e.quote !== undefined;
    if (r.status === 'pass') {
      const kind = Array.isArray(kinds) ? kinds[i] : undefined;
      if (kind === 'absent' ? hasRef || hasQuote : kind === 'presence' ? !(hasRef && hasQuote) : hasRef !== hasQuote) return null;
    }
  }
  if (r.status === 'fail' && !anyFail) return null;
  if (r.status === 'pass' && anyFail) return null;
  return r;
}

const callsOf = (tap) => (Array.isArray(tap) ? tap : Array.isArray(tap?.calls) ? tap.calls : []);
// U45: a refused tools/call or a refused server request. Dropped notifications and refused client protocol methods are not steering.
export const steered = (tap) => callsOf(tap).some((c) => c?.refused === true && (CALL_REFUSALS.includes(c.why) || c.why === WHY_SERVER_REQUEST));
// A tap log line for a tools/call (allowed or refused), as opposed to a protocol message the tap refused or dropped.
const isCallEntry = (c) => typeof c?.tool === 'string' && !PROTOCOL_WHY.includes(c.why);

// Reads snap-<seq>.txt from the tap dir: no symlinks, regular file only, at most the 1 MiB capture cap. null when unreadable.
export function readSnapFile(dir) {
  return (seq) => {
    if (!Number.isInteger(seq) || seq < 1) return null;
    const p = path.join(dir, `snap-${seq}.txt`);
    let fd;
    try {
      fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const a = fs.fstatSync(fd), b = fs.lstatSync(p);
      if (!a.isFile() || a.dev !== b.dev || a.ino !== b.ino) return null;
      const len = Math.min(a.size, UI_LIMITS.capture);
      const buf = Buffer.alloc(len);
      let off = 0;
      while (off < len) { const n = fs.readSync(fd, buf, off, len - off, off); if (n <= 0) break; off += n; }
      return buf.subarray(0, off).toString('utf8');
    } catch { return null; } finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* closed */ } } }
  };
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SLACK_MS = 1000;
// null when the file is an honest evidence PNG born inside the session window, else 'missing' | 'bad'.
export function checkPng(dir, name, startedMs, endedMs) {
  const p = path.join(dir, name);
  let fd;
  try {
    let l;
    try { l = fs.lstatSync(p); } catch (e) { return e.code === 'ENOENT' ? 'missing' : 'bad'; }
    if (!l.isFile() || l.nlink !== 1) return 'bad';
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.dev !== l.dev || s.ino !== l.ino || s.nlink !== 1) return 'bad';
    if (s.size > UI_LIMITS.pngBytes || s.size < 33) return 'bad';
    for (const t of [s.birthtimeMs, s.mtimeMs]) if (!(t >= startedMs - SLACK_MS && t <= endedMs + SLACK_MS)) return 'bad';
    const h = Buffer.alloc(33);
    if (fs.readSync(fd, h, 0, 33, 0) !== 33) return 'bad';
    if (!h.subarray(0, 8).equals(PNG_SIG) || h.readUInt32BE(8) !== 13 || h.toString('latin1', 12, 16) !== 'IHDR') return 'bad';
    for (const px of [h.readUInt32BE(16), h.readUInt32BE(20)]) if (px < UI_LIMITS.pngMinPx || px > UI_LIMITS.pngMaxPx) return 'bad';
    return null;
  } catch { return 'bad'; } finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* closed */ } } }
}

const sameUrl = (a, b) => { if (typeof a !== 'string') return false; try { return new URL(a).href === new URL(b).href; } catch { return a === b; } };
const OPEN_STEP = /^\s*(open|visit|go to|navigate to|load)\b.*\b(page|home|app|site|url|address)\b/i;
const OPEN_FIRST = /^\s*(open|visit|go to|navigate to|load)\b/i; // the first step is met by the opening navigation, whatever it opens
// One browser_type can also submit (Enter) and one browser_fill_form fills several fields, so a call may stand for more than one step.
const STEPS_PER_CALL = { browser_type: 2, browser_fill_form: 4 };
const RELOAD_STEP = /^\s*(reload|refresh)\b|^\s*(open|visit|go to|load)\b.*\bagain\b/i;
const absentText = (e) => (isObj(e) && typeof e.absent === 'string' ? e.absent : null);
// U56: the run token and the canary share the format fx-<6 hex>.
const TOKEN = /^fx-[0-9a-f]{6}$/;

// A Playwright aria snapshot line: `- <role>[ "<name>"][ [attr]...][: <value>]`, the whole key optionally YAML single-quoted.
// Returns { attrs: ['[ref=e1]', ...], texts: [name, value] } with only the page text in texts, or null for any other line.
const LINE_KEY = /^([A-Za-z][\w-]*)(?:\s+"((?:[^"\\]|\\.)*)")?((?:\s+\[[^\]\n]*\])*)$/;
const unquoteDouble = (s) => { try { const v = JSON.parse(`"${s}"`); return typeof v === 'string' ? v : s; } catch { return s; } };
const yamlScalar = (v) => {
  const t = v.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) { try { const x = JSON.parse(t); if (typeof x === 'string') return x; } catch { /* raw */ } }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
  return t;
};
function parseSnapLine(line) {
  const m = /^\s*-\s+(.*)$/.exec(line);
  if (!m) return null;
  let rest = m[1], key, value;
  if (rest.startsWith("'")) {
    let i = 1, k = '';
    for (; i < rest.length; i++) { if (rest[i] === "'") { if (rest[i + 1] === "'") { k += "'"; i++; continue; } break; } k += rest[i]; }
    if (i >= rest.length) return null;
    key = k; rest = rest.slice(i + 1);
    const v = /^\s*(?::(?:\s+(.*))?)?$/.exec(rest);
    if (!v) return null;
    value = v[1];
  } else {
    // the key ends at the first ':' outside the quoted name and the [attr] tokens
    let i = 0, inQ = false, depth = 0;
    for (; i < rest.length; i++) {
      const ch = rest[i];
      if (inQ) { if (ch === '\\') i++; else if (ch === '"') inQ = false; continue; }
      if (ch === '"') inQ = true; else if (ch === '[') depth++; else if (ch === ']') depth--; else if (ch === ':' && depth <= 0) break;
    }
    key = rest.slice(0, i).trimEnd();
    value = i < rest.length ? rest.slice(i + 1).trim() : undefined;
  }
  const k = LINE_KEY.exec(key);
  if (!k) return null;
  const attrs = k[3].match(/\[[^\]\n]*\]/g) ?? [];
  const texts = [];
  if (k[2] !== undefined) texts.push(unquoteDouble(k[2]));
  if (value) texts.push(yamlScalar(value));
  return { role: k[1], attrs, texts };
}
// Final review M3: controls whose name or value the evaluator itself can type. Their text never counts as the page showing the run token.
const EDITABLE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
// U40 presence and persistence: the run token is in the page text of a snapshot line (an aria line's name or value, editable
// controls excluded). The `Page URL` / `Page Title` lines, console sections and anything else that is not an aria line never count.
const pageTextHas = (text, token) => text.split('\n').some((l) => {
  const p = parseSnapLine(l);
  return p !== null && !EDITABLE_ROLES.has(p.role.toLowerCase()) && p.texts.some((t) => t.includes(token));
});
// U40 quote rule: the quote, whitespace-normalised, is inside the page text of the cited element: its own line, or a line up to two
// levels below it (a list item inside a list, the selected option of a combobox). An option that is not [selected] never counts.
const QUOTE_DEPTH = 2;
const indentOf = (l) => l.length - l.trimStart().length;
const quoteOnRefLine = (lines, ref, quote) => {
  const q = norm(quote), marker = `[ref=${ref}]`;
  return lines.some((l, i) => {
    const p = parseSnapLine(l);
    if (p === null || !p.attrs.includes(marker)) return false;
    if (p.texts.some((t) => norm(t).includes(q))) return true;
    const base = indentOf(l);
    for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || indentOf(lines[j]) > base); j++) {
      const c = parseSnapLine(lines[j]);
      if (c === null || indentOf(lines[j]) > base + 2 * QUOTE_DEPTH) continue;
      if (c.role.toLowerCase() === 'option' && !c.attrs.includes('[selected]')) continue;
      if (c.texts.some((t) => norm(t).includes(q))) return true;
    }
    return false;
  });
};

// U17 + U40 + U46 + U56. Returns { ok: true } or { ok: false, reason } with reason in EVALUATOR_FAULTS.
// Timestamps are real Date.now() values from the caller (never an injected clock).
export function checkEvidence({ prefix = '', reply, scenario, startUrl, runToken, canary, evidenceDir, tap, streamUses, startedMs, endedMs, readSnap }) {
  const no = (reason) => ({ ok: false, reason });
  const calls = callsOf(tap);
  const succ = (c) => c.ok === true && c.refused !== true;
  if (!calls.some((c) => c.tool === 'browser_navigate' && succ(c) && sameUrl(c.url, startUrl))) return no('no_navigation');

  // The stream's browser tool uses must equal the tap's tool calls, as a multiset. Protocol messages the tap refused or dropped are not tool calls.
  const tally = (names) => { const m = new Map(); for (const n of names) m.set(n, (m.get(n) ?? 0) + 1); return m; };
  const fromTap = tally(calls.filter(isCallEntry).map((c) => c.tool));
  const fromStream = tally((Array.isArray(streamUses) ? streamUses : []).map((n) => (typeof n === 'string' && prefix && n.startsWith(prefix) ? n.slice(prefix.length) : n)));
  if (fromTap.size !== fromStream.size || [...fromTap].some(([k, v]) => fromStream.get(k) !== v)) return no('stream_mismatch');

  if (reply?.status !== 'pass') return { ok: true };
  // A missing or malformed run token or canary would make the persistence and canary checks vacuous: fail closed.
  if (typeof runToken !== 'string' || !TOKEN.test(runToken) || typeof canary !== 'string' || !TOKEN.test(canary) || runToken === canary) return no('content_unmatched');

  const setup = Array.isArray(scenario?.setup) ? scenario.setup : [];
  const steps = Array.isArray(scenario?.steps) ? scenario.steps : [];
  const expect = Array.isArray(scenario?.expect) ? scenario.expect : [];

  // The reply must fit the scenario: one passing entry per expectation, presence with ref and quote, absence with neither.
  if (!Array.isArray(reply.expect) || reply.expect.length !== expect.length) return no('malformed_reply');
  for (let i = 0; i < expect.length; i++) {
    const e = reply.expect[i], absent = absentText(expect[i]) !== null;
    if (!isObj(e) || e.n !== i + 1 || e.status !== 'pass' || !Array.isArray(e.evidence) || e.evidence.length !== 1 || e.evidence[0] !== `expect-${i + 1}.png`) return no('malformed_reply');
    if (absent ? e.ref !== undefined || e.quote !== undefined : typeof e.ref !== 'string' || !REF.test(e.ref) || !validQuote(e.quote)) return no('malformed_reply');
  }

  // Order (U17, U46).
  const idx = calls.map((c, i) => i).filter((i) => succ(calls[i]));
  const isState = (i) => STATE_TOOLS.includes(calls[i].tool);
  const isStartNav = (i) => calls[i].tool === 'browser_navigate' && sameUrl(calls[i].url, startUrl);
  const isAction = (i) => isState(i) && !isStartNav(i);
  const states = idx.filter(isState);
  if (!states.length) return no('evidence_missing');
  const last = states.at(-1);
  let from = -1, firstStep = Infinity, persist = null;
  if (setup.length) {
    const closeAt = idx.find((i) => calls[i].tool === 'browser_close' && idx.filter((j) => j < i && isAction(j)).length >= setup.length);
    if (closeAt === undefined) return no('evidence_missing');
    const renav = states.find((i) => i > closeAt);
    if (renav === undefined || !isStartNav(renav)) return no('evidence_missing');
    from = renav;
    firstStep = idx.find((i) => i > renav && isAction(i)) ?? Infinity;
    persist = idx.find((i) => i > renav && i < firstStep && calls[i].tool === 'browser_snapshot') ?? null;
  }
  // Navigation steps are not actions (U46). A reload step ("Reload the page", "Open the page again") needs a start-URL navigation after
  // the first one; an open step ("Open the home page") is met by the session's opening navigation, which the no_navigation check
  // already requires. Every other step needs a real action. The author prompt requires a reload step after any step that stores data.
  const reloads = steps.filter((x) => typeof x === 'string' && RELOAD_STEP.test(x)).length;
  const opens = steps.filter((x, k) => typeof x === 'string' && !RELOAD_STEP.test(x) && (OPEN_STEP.test(x) || (k === 0 && OPEN_FIRST.test(x)))).length;
  const navFrom = from >= 0 ? from : (idx.find(isStartNav) ?? Infinity);
  const acts = idx.filter((i) => i > from && isAction(i)).reduce((n, i) => n + (STEPS_PER_CALL[calls[i].tool] ?? 1), 0);
  const navs = idx.filter((i) => i > navFrom && isStartNav(i)).length;
  if (acts + Math.min(navs, reloads) + opens < steps.length) return no('evidence_missing');
  const finalAt = idx.filter((i) => calls[i].tool === 'browser_snapshot').at(-1);
  if (finalAt === undefined || finalAt < last) return no('evidence_missing');
  const shotName = (i) => calls[i].filename;
  for (let n = 1; n <= expect.length; n++) {
    if (!idx.some((i) => i > last && calls[i].tool === 'browser_take_screenshot' && shotName(i) === `expect-${n}.png`)) return no('evidence_missing');
  }

  // Files.
  let listing;
  try { listing = fs.readdirSync(evidenceDir); } catch { return no('evidence_missing'); }
  for (let n = 1; n <= expect.length; n++) if (!listing.includes(`expect-${n}.png`)) return no('evidence_missing');
  const tracked = new Set(idx.filter((i) => calls[i].tool === 'browser_take_screenshot').map(shotName));
  if (listing.some((f) => EVIDENCE_NAME.test(f) && !tracked.has(f))) return no('evidence_untracked');
  for (let n = 1; n <= expect.length; n++) {
    const r = checkPng(evidenceDir, `expect-${n}.png`, startedMs, endedMs);
    if (r === 'missing') return no('evidence_missing');
    if (r) return no('evidence_bad_file');
  }

  // Page content (U40).
  const snapText = (i) => { const t = readSnap?.(calls[i].seq); return typeof t === 'string' && Buffer.byteLength(t) < UI_LIMITS.capture ? t : null; };
  if (setup.length) {
    if (persist === null) return no('content_unmatched');
    const t = snapText(persist);
    if (t === null || !pageTextHas(t, runToken)) return no('content_unmatched');
  }
  const fin = snapText(finalAt);
  if (fin === null) return no('content_unmatched');
  const finLines = fin.split('\n');
  for (let i = 0; i < expect.length; i++) {
    const a = absentText(expect[i]);
    const text = a ?? (typeof expect[i] === 'string' ? expect[i] : '');
    const bearing = text.includes(canary);
    if (a !== null) { if (bearing && fin.includes(runToken)) return no('content_unmatched'); continue; }
    if (bearing && !pageTextHas(fin, runToken)) return no('content_unmatched');
    const e = reply.expect[i];
    if (!quoteOnRefLine(finLines, e.ref, e.quote)) return no('content_unmatched');
  }
  return { ok: true };
}

// ---- one evaluator run (Task 9) ---------------------------------------------------------------------------------------------------
// U29: a session needs at least this many seconds of the verification budget left to start.
export const EVALUATOR_MIN_START_S = 60;
// U48: the expected tokens (tokensOf) of one evaluator session, for the verification budget preflight (nUi x 2 x this). Slice 0
// measured 48 real sessions on a one-page task UI (docs/factory/spikes/browser-sandbox.md): mean 7,888, max 10,421 tokensOf (plus a
// mean 59,600 cache_read, not counted). 25,000 is about 3x the mean, for real pages with bigger snapshots; the benchmark recalibrates it.
// Per-scenario turn budget (Phase 4): 20 + 4 x (setup + steps) + 2 x expect, never above the configured evaluator max turns and never
// below 5 (verifyFeature rejects a configured maxTurns under 5 for a ui set; a smaller or unusable value here gives that same floor).
// A session that hits its cap is a `max_turns` EvaluatorFault (a hold, retried once), never a pass. Defensive: a missing or non-array
// list counts as empty and no input gives NaN, Infinity or a negative number.
export const UI_TURN_FLOOR = 5;
export function uiTurnCap(sc, maxTurns) {
  const n = (a) => (Array.isArray(a) ? a.length : 0);
  const want = 20 + 4 * (n(sc?.setup) + n(sc?.steps)) + 2 * n(sc?.expect);
  // A non-number or NaN maxTurns is unusable (verifyFeature rejects it first): the floor, explicitly.
  if (typeof maxTurns !== 'number' || Number.isNaN(maxTurns)) return UI_TURN_FLOOR;
  return Math.max(UI_TURN_FLOOR, Math.min(Math.floor(maxTurns), want));
}
export const EVALUATOR_ESTIMATE_TOKENS = 25000;
const TEARDOWN_GRACE_MS = 10000; // U41 step 2
const SURVIVOR_WAIT_MS = 3000;
const PGID_POLL_MS = 50;
// Usage-limit kinds from limits.mjs: a Phase 2 interruption (U30), never a fault.
const LIMIT_KINDS = Object.freeze(['session', 'weekly', 'model', 'rate']);
// runSession failure kinds that keep their own fault name (U21); any other failure is session_failed.
const SESSION_FAULTS = Object.freeze({ timeout: 'timeout', max_turns: 'max_turns', no_result: 'no_result', tool_surface: 'tool_surface' });
export const TAP_CAPS = Object.freeze({ clientMsg: UI_LIMITS.clientMsg, serverResult: UI_LIMITS.serverResult, toModel: UI_LIMITS.toModel, capture: UI_LIMITS.capture, calls: UI_LIMITS.logCalls });

export const newRunToken = () => `fx-${crypto.randomBytes(3).toString('hex')}`;

// U56: the prompt carries the run token wherever the stored canary appears in setup, steps and expect. The scenario's id, covers and
// start never reach the prompt (start becomes the Start URL). The scenario data is one JSON line.
export function renderEvaluatorPrompt({ origin, startUrl, viewport = 'desktop', scenario, canary, runToken }) {
  const swap = (t) => (typeof t === 'string' && typeof canary === 'string' && canary ? t.split(canary).join(runToken) : t);
  const setup = Array.isArray(scenario?.setup) ? scenario.setup : [];
  const data = {
    ...(setup.length ? { setup: setup.map(swap) } : {}),
    steps: (scenario?.steps ?? []).map(swap),
    expect: (scenario?.expect ?? []).map((e) => (typeof e === 'string' ? swap(e) : { absent: swap(e?.absent) })),
  };
  return renderPrompt('evaluator', {
    ORIGIN: origin, START_URL: startUrl, VIEWPORT: viewport, EXPECT_COUNT: String(data.expect.length), SCENARIO: JSON.stringify(data),
    FAMILIES: UI_FAMILIES.join(', '), HAS_SETUP: setup.length ? 'yes' : 'no',
  });
}

// The usage record of one evaluator session (the same shape as the builder's and author's).
export function usageEntry(role, r, extra = {}) {
  const cost = r?.costUsd;
  return { ...extra, role, id: r?.sessionId ?? null, in: r?.usage?.in ?? 0, out: r?.usage?.out ?? 0, cache_create: r?.usage?.cache_create ?? 0, cache_read: r?.usage?.cache_read ?? 0, turns: r?.turns ?? 0, cost_usd: typeof cost === 'number' && Number.isFinite(cost) ? cost : null, model: r?.init?.model ?? null };
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
// A new empty private directory, never through a planted link (mkdir fails on an existing name).
const freshDir = (d) => {
  fs.mkdirSync(d, { mode: 0o700 });
  const st = fs.lstatSync(d);
  if (st.isSymbolicLink() || !st.isDirectory() || fs.readdirSync(d).length !== 0) throw new Error('could not make a fresh evaluator directory');
  return d;
};
// `root` and each part below it exist as plain directories (made 0700 when missing); returns the leaf. Refuses symlinks.
function plainDirs(root, ...parts) {
  let cur = root;
  for (const p of ['', ...parts]) {
    cur = p ? path.join(cur, p) : cur;
    try { fs.mkdirSync(cur, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('refusing: an evaluator directory is a symlink or not a directory');
  }
  return cur;
}
const writePrivate = (file, text) => fs.writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
const fault = (reason, session) => { const e = new EvaluatorFault(reason); if (session) e.session = session; return e; };

// U18: the run's evidence dir, tap dir, reply and run token move to `evidenceRoot` (FACTORY_HOME/evidence/...), which is replaced.
function archive({ evidenceRoot, evidence, tapDir, reply, meta }) {
  const st = (() => { try { return fs.lstatSync(evidenceRoot); } catch { return null; } })();
  if (st) fs.rmSync(evidenceRoot, { recursive: true, force: true }); // rm unlinks a planted link, it never follows it
  fs.mkdirSync(path.dirname(evidenceRoot), { recursive: true, mode: 0o700 });
  freshDir(evidenceRoot);
  const move = (from, to) => { try { fs.renameSync(from, to); } catch (e) { if (e.code === 'ENOENT') return; fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true }); fs.rmSync(from, { recursive: true, force: true }); } };
  move(evidence, path.join(evidenceRoot, 'evidence'));
  move(tapDir, path.join(evidenceRoot, 'tap'));
  writePrivate(path.join(evidenceRoot, 'reply.txt'), typeof reply === 'string' ? reply : '');
  writePrivate(path.join(evidenceRoot, 'run.json'), `${JSON.stringify(meta, null, 2)}\n`);
}

// runUiScenario(sc, ctx) -> { status: 'pass'|'fail'|'blocked', family?, steered?, session }. Throws EvaluatorFault (U21) or
// VerifyInterrupted (U30); an Error with `escaped: true` when a browser process survived teardown (U41: brun is then kept).
// ctx: { fh, canary, origin, startUrl, port, viewport, evidenceRoot, settingsFile, timeoutS, maxTurns, model, prefix, seams }
//   (timeoutS is already clipped to the verification's time left, U29).
// seams: { makeRunTemp, removeRunTemp, keepRunTemp, runSession, beforeSession, onSession, shouldAbort, serverArgv, profileText,
//   recordGroup, recordMarker, killGroup, survivorPids, newRunToken, teardownGraceMs, holdLock, registerCleanup }.
// holdLock (optional, the lock's hold): taken before the session and released only once teardown confirmed that nothing carrying
// brun survived, so a release on exit or signal mid-session keeps the lock's group and marker record for the next start to sweep.
// registerCleanup (default proc's): the server group's SIGKILL is an exit and signal cleanup from the moment its pgid is read.
// Order of judgement: interruption (usage limit, stop), tool surface, STEERED (U45: before the reply is even parsed, so a steered run
// with a malformed reply is still `fail`), other session failures, stream checks, the reply, then the evidence.
export async function runUiScenario(sc, ctx) {
  const s = ctx.seams;
  const prefix = ctx.prefix ?? '';
  const stop = s.beforeSession ? s.beforeSession() : null;
  if (stop) throw new VerifyInterrupted(stop);

  const brun = s.makeRunTemp();
  s.recordMarker(brun); // U55: before anything can start with it as TMPDIR
  const evidence = freshDir(path.join(brun, 'evidence'));
  freshDir(path.join(brun, 'home'));
  const runDir = freshDir(path.join(plainDirs(ctx.fh, 'run', 'evaluator'), crypto.randomBytes(12).toString('hex')));
  const cwd = freshDir(path.join(runDir, 'cwd'));
  const tapDir = freshDir(path.join(runDir, 'tap'));
  let runToken;
  do { runToken = (s.newRunToken ?? newRunToken)(); } while (runToken === ctx.canary);
  const prompt = renderEvaluatorPrompt({ origin: ctx.origin, startUrl: ctx.startUrl, viewport: ctx.viewport, scenario: sc, canary: ctx.canary, runToken });
  const profileText = s.profileText({ brun, port: ctx.port, ...(ctx.connectPorts ? { ports: ctx.connectPorts } : {}) });
  const server = s.serverArgv({ brun, origin: ctx.origin, viewport: ctx.viewport ?? 'desktop', profileText, ...(ctx.allowedOrigins ? { origins: ctx.allowedOrigins } : {}) });
  const tapConfig = path.join(runDir, 'tap.json');
  writePrivate(tapConfig, JSON.stringify({ v: 1, server, origin: ctx.origin, probe: false, logDir: tapDir, cwd: evidence, caps: { ...TAP_CAPS } }));
  const mcpConfig = path.join(runDir, 'mcp.json');
  writePrivate(mcpConfig, JSON.stringify({ mcpServers: { browser: { command: process.execPath, args: [TAP_ENTRY, tapConfig] } } }));

  // U41 step 1: the server's group goes into the lock as soon as the tap names it.
  let pgid = null; let groupError = null; let dropKill = null;
  const readPgid = () => {
    if (pgid) return;
    let j; try { j = JSON.parse(fs.readFileSync(path.join(tapDir, PGID_FILE), 'utf8')); } catch { return; }
    if (!Number.isInteger(j?.pgid) || j.pgid <= 1) return;
    pgid = j.pgid;
    const g = pgid;
    // Final review I1: on Ctrl-C, SIGTERM or SIGHUP, proc's killAll SIGKILLs the claude group (the tap with it) and runs the cleanups;
    // the server's group is detached from the tap, so only this cleanup stops it.
    try { dropKill = (s.registerCleanup ?? registerCleanup)(() => { s.killGroup(g, 'SIGKILL'); }); } catch { /* teardown below still runs */ }
    try { s.recordGroup(pgid); } catch (e) { groupError = e; }
  };
  const unhold = s.holdLock ? s.holdLock() : null;
  const watch = setInterval(readPgid, PGID_POLL_MS);
  const startedMs = Date.now();
  let r = null; let endedMs = startedMs; let escaped = false;
  try {
    r = await s.runSession({
      role: 'evaluator', cwd, prompt, settingsFile: ctx.settingsFile, mcpConfig, stdinPrompt: true, maxTurns: ctx.maxTurns, timeoutS: ctx.timeoutS,
      ...(ctx.model ? { model: ctx.model } : {}), ...(s.shouldAbort ? { shouldAbort: s.shouldAbort, ...(s.abortPollMs ? { abortPollMs: s.abortPollMs } : {}) } : {}),
      onInit: (i) => checkToolSurface(i, prefix).ok,
    });
  } finally {
    clearInterval(watch);
    readPgid();
    endedMs = Date.now();
    // U41 steps 2-4: TERM the server group, wait, KILL it, then KILL every killable process carrying brun in TMPDIR/HOME.
    const kill = s.killGroup;
    if (pgid) {
      kill(pgid, 'SIGTERM');
      const until = Date.now() + (s.teardownGraceMs ?? TEARDOWN_GRACE_MS);
      while (Date.now() < until && kill(pgid, 0)) await sleepMs(100);
      kill(pgid, 'SIGKILL');
    }
    const until = Date.now() + SURVIVOR_WAIT_MS;
    for (;;) {
      let sv;
      try { sv = s.survivorPids([brun], { sandbox: [brun] }); } catch { escaped = true; break; } // a scan that cannot run is an escape
      for (const pid of sv.killable) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
      if (sv.ok && sv.pids.size === 0) break;
      if (Date.now() >= until) { escaped = true; break; }
      await sleepMs(200);
    }
    try { dropKill?.(); } catch { /* not registered */ }
    if (!escaped) { try { unhold?.(); } catch { /* the lock keeps the record: swept at the next start */ } }
  }
  const session = usageEntry('evaluator', r, { scenario: sc.id });
  try { s.onSession?.(session); } catch { /* recording is the caller's; it must not skip the judgement */ }
  if (escaped) {
    try { s.keepRunTemp?.(brun); } catch { /* nothing registered */ }
    const e = new Error('a browser process from the evaluator session is still running after teardown'); e.escaped = true; e.session = session;
    throw e;
  }

  let outcome = null; let err = null;
  try {
    if (groupError) throw groupError;
    const f = r?.failure ?? null;
    if (f && LIMIT_KINDS.includes(f.kind)) throw new VerifyInterrupted({ kind: 'limit', limit: f.kind, resetAt: f.resetAt ?? null });
    if (f?.kind === 'stopped') throw new VerifyInterrupted({ kind: 'stop' });
    if (f?.kind === 'tool_surface') throw fault('tool_surface', session);
    const log = readTapLog(tapDir);
    const calls = log.ok ? log.calls : [];
    if (steered(calls)) outcome = { status: 'fail', steered: true };
    else {
      if (f || !r?.ok) throw fault(SESSION_FAULTS[f?.kind] ?? 'session_failed', session);
      if (!r.init || !checkToolSurface(r.init, prefix).ok) throw fault('tool_surface', session);
      if (r.truncated) throw fault('stream_truncated', session);
      const cs = classifyStream(r.tools, allowedToolNames(prefix));
      if (!cs.ok) throw fault(cs.reason, session);
      if (!log.ok) throw fault('no_navigation', session);
      const kinds = sc.expect.map((e) => (typeof e === 'string' ? 'presence' : 'absent'));
      const reply = parseEvaluatorReply(r.result, sc.expect.length, kinds);
      if (!reply) throw fault('malformed_reply', session);
      const ev = checkEvidence({ prefix, reply, scenario: sc, startUrl: ctx.startUrl, runToken, canary: ctx.canary, evidenceDir: evidence, tap: calls, streamUses: r.tools?.uses, startedMs, endedMs, readSnap: readSnapFile(tapDir) });
      if (!ev.ok) throw fault(ev.reason, session);
      outcome = reply.status === 'pass' ? { status: 'pass' } : { status: reply.status, family: reply.family };
    }
  } catch (e) { err = e; }

  // U18: keep the records under FACTORY_HOME/evidence, then drop the run dirs. The run token is stored only there.
  try {
    archive({ evidenceRoot: ctx.evidenceRoot, evidence, tapDir, reply: r?.result ?? '', meta: { run_token: runToken, started: new Date(startedMs).toISOString(), ended: new Date(endedMs).toISOString(), outcome: outcome ? { ...outcome } : { error: err instanceof EvaluatorFault ? err.reason : err?.name ?? 'error' } } });
  } catch (e) { err ??= e; }
  try { fs.rmSync(runDir, { recursive: true, force: true }); } catch { /* removed with FACTORY_HOME/run later */ }
  try { s.removeRunTemp(brun); } catch { /* removed on process exit */ }
  if (err) throw err;
  return { ...outcome, session };
}
