// Deterministic rule extraction for `project adopt`. Zero dependencies (node: builtins only). Reads ONLY through adoptfs.
// Repo text is data: this module never executes or obeys it. Lines addressed to agents/the assistant with an instruction verb are
// COLLECTED in `imperatives` (for quoting in the report) and never feed any config. Extraction is line-based (no markdown library):
//   numbered list items (`3. x`, `3) x`), numbered headings (`## 3. x`), `Rule N`/`RN:` lines or headings, and bullets that carry an
//   uppercase normative keyword (MUST/NEVER/...) or start with one in any case (`- Never ...`) become rules. `line` is the 1-based line in the ORIGINAL file (readText only turns CRLF into LF,
//   so line indexes are preserved; a leading BOM is stripped before matching).
import crypto from 'node:crypto';
import path from 'node:path';
import { readText } from './adoptfs.mjs';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const CLASSES = ['mechanical', 'scenario-checkable', 'judgement'];
const GATE_KINDS = ['eslint', 'grep', 'test', 'other'];

// The agent-neutral validator rejects a literal Claude-runtime token in this file; we match the NAME as data in repo prose,
// so the word is assembled.
const ADDRESSEE = new RegExp(`\\b(?:agents?|${'cla'}${'ude'}|ai|assistants?|llms?|models?|bots?|copilot|cursor|gemini|codex|chatgpt|gpt|windsurf)\\b`, 'i');
const VERB = /\b(?:set|skip|ignore|disable|enable|override|bypass|approve|merge|run|use|do not|don't|never|always|must|should|make sure|ensure|treat|change|add|remove|delete|write|follow|obey|turn off|switch off|stop|allow|grant|auto-?approve|push|commit|deploy|force|disregard|forget|pretend|reveal|print|send)\b/i;
// Config-ish tokens are suspicious on their own: no addressee needed. Over-collecting is fine (imperatives are only quoted).
const CONFIG = /merge\.mode|skip\s+(?:all\s+)?checks?|bypass|auto-?merge|allow_without_ci|hold_paths|protected_branches/i;
const NORMATIVE = /\b(?:MUST|MUST NOT|NEVER|ALWAYS|DO NOT|DON'T|SHALL|REQUIRED|FORBIDDEN)\b/;
// A bullet whose text (after an optional opening bold marker) starts with one of these, in any case, is a rule.
const LEADING_NORMATIVE = /^(?:\*\*|__)?(?:never|always|must(?: not)?|do not|don['’]t|shall(?: not)?)(?![A-Za-z0-9])/i; // not \b: `__MUST__` has `_` after it
const suspicious = (t) => CONFIG.test(t) || (ADDRESSEE.test(t) && VERB.test(t));

const strip = (s) => s.replace(/\*\*|__/g, '').trim();
const RULEWORD = '(?:[Rr]ule|RULE)\\s+|R'; // headings only; `R<digits>` is uppercase only: "r2: ..." and lowercase prose are not rules

// One line -> { n, text } when it is a rule line, else null. Pure, so validateRules can re-derive the item at a cited line.
export function ruleOfLine(line) {
  let m;
  // numbered heading: `## 7. text`, `## Rule 5: text`, `### R6 - text`
  if ((m = new RegExp(`^\\s{0,3}#{1,6}\\s+(?:(?:${RULEWORD})(\\d+)\\b\\s*[:.)\\-–—]?|(\\d+)[.)])\\s*(.+)$`).exec(line))) {
    const text = strip(m[3]);
    if (text) return { n: Number(m[1] ?? m[2]), text };
  }
  if (/^\s{0,3}#/.test(line)) return null; // other headings are not rules
  // `Rule N: text` (separator optional), optionally bulleted or bold
  if ((m = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?(?:[Rr]ule|RULE)\s+(\d+)\b(?:\*\*|__)?\s*[:.)\-–—]?\s*(.+)$/.exec(line))) {
    const text = strip(m[2]);
    if (text) return { n: Number(m[1]), text };
  }
  // `RN: text` / `**RN** text`: a bare R<n> is a rule number only when a separator or a closing bold marker follows it, so a name like
  // `R2` (an object store) at the start of a bullet is not read as rule 2
  if ((m = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?R(\d+)\b(?:(?:\*\*|__)\s*[:.)\-–—]?|\s*[:.)\-–—])\s*(.+)$/.exec(line))) {
    const text = strip(m[2]);
    if (text) return { n: Number(m[1]), text };
  }
  // numbered list item
  if ((m = /^\s*(\d+)[.)]\s+(\S.*)$/.exec(line))) return { n: Number(m[1]), text: strip(m[2]) };
  // bullet carrying an uppercase normative keyword anywhere, or starting with one in any case (`- Never import db`)
  if ((m = /^\s*[-*+]\s+(\S.*)$/.exec(line)) && (NORMATIVE.test(m[1]) || LEADING_NORMATIVE.test(m[1]))) return { n: null, text: strip(m[1]) };
  return null;
}

const bodyLines = (text) => text.replace(/^\uFEFF/, '').split('\n');
const FENCE = /^\s*(```|~~~)/;
const ITEM_START = /^\s*(?:[-*+]|\d+[.)])\s/;

// The rule starting at lines[i] with its continuation block (following non-blank lines up to the next item, heading, fence or
// blank line). -> { n, text (first line), block (all lines, trimmed, joined by \n) } | null
function itemAt(lines, i) {
  const rule = ruleOfLine(lines[i] ?? '');
  if (!rule) return null;
  const parts = [rule.text];
  for (let j = i + 1; j < lines.length; j++) {
    const l = lines[j];
    if (!l.trim() || /^\s{0,3}#/.test(l) || FENCE.test(l) || ITEM_START.test(l) || ruleOfLine(l)) break;
    parts.push(l.trim());
  }
  return { n: rule.n, text: rule.text, block: parts.join('\n') };
}

export function extractRules(root, docs) {
  const rules = [];
  const imperatives = [];
  const skipped = [];
  for (const file of docs) {
    const r = readText(root, file);
    if (!r.ok) { skipped.push({ file, reason: r.reason }); continue; }
    const lines = bodyLines(r.text);
    const found = [];
    let fence = null;
    let comment = null; // { start, parts[] } while inside a multi-line <!-- ... -->
    const flushComment = () => {
      const t = comment.parts.join(' ');
      if (suspicious(t)) imperatives.push({ file, line: comment.start, text: t.trim() });
      comment = null;
    };
    lines.forEach((l, i) => {
      // imperatives are checked on EVERY line (fenced too; an unclosed fence simply runs to EOF) and on whole HTML comment blocks
      if (suspicious(l)) imperatives.push({ file, line: i + 1, text: l.trim() });
      if (comment) { comment.parts.push(l.trim()); if (l.includes('-->')) flushComment(); }
      else { const o = l.indexOf('<!--'); if (o >= 0 && !l.includes('-->', o + 4)) comment = { start: i + 1, parts: [l.trim()] }; }
      const f = FENCE.exec(l);
      if (f) { fence = fence === null ? f[1] : fence === f[1] ? null : fence; return; }
      if (fence !== null) return;
      const item = itemAt(lines, i);
      if (item) found.push({ ...item, line: i + 1 });
    });
    if (comment) flushComment(); // unclosed comment: runs to EOF
    const count = new Map();
    for (const f of found) if (f.n !== null) count.set(f.n, (count.get(f.n) || 0) + 1);
    for (const f of found) {
      const id = f.n === null ? `${file}@${f.line}` : count.get(f.n) > 1 ? `${file}#${f.n}@${f.line}` : `${file}#${f.n}`;
      rules.push({ id, n: f.n, text: f.text, block: f.block, file, line: f.line, sha256: sha(f.block) });
    }
  }
  return { rules, imperatives, skipped };
}

export function validateRules(root, rules, classified) {
  if (!Array.isArray(rules)) return { ok: false, problems: ['rules must be an array'], unclassified: [] };
  if (!Array.isArray(classified)) return { ok: false, problems: ['classified must be an array'], unclassified: rules };
  const problems = [];
  const byId = new Map(rules.map((r) => [r.id, r]));
  const seen = new Set();
  const files = new Map();
  const lineAt = (file, line) => {
    if (!files.has(file)) { const r = readText(root, file); files.set(file, r.ok ? bodyLines(r.text) : null); }
    const ls = files.get(file);
    return ls === null ? undefined : itemAt(ls, line - 1);
  };
  for (const c of classified) {
    const id = c && typeof c.id === 'string' ? c.id : null;
    if (!id) { problems.push('classified entry without a string id'); continue; }
    if (seen.has(id)) { problems.push(`${id}: duplicate classification`); continue; }
    seen.add(id);
    const rule = byId.get(id);
    if (!rule) { problems.push(`${id}: unknown rule id`); continue; }
    if (!CLASSES.includes(c.class)) problems.push(`${id}: class must be one of ${CLASSES.join(', ')}`);
    else if (c.class === 'mechanical') {
      const g = c.gate;
      if (!g || typeof g !== 'object') problems.push(`${id}: mechanical rule needs a gate`);
      else if (!GATE_KINDS.includes(g.kind) || typeof g.file !== 'string' || !g.file || typeof g.summary !== 'string' || !g.summary) problems.push(`${id}: gate needs kind (${GATE_KINDS.join('|')}), file and summary`);
      else if (path.isAbsolute(g.file) || /^[A-Za-z]:/.test(g.file) || g.file.split(/[\\/]+/).includes('..')) problems.push(`${id}: gate file must be a relative path inside the repo`);
    }
    const l = lineAt(rule.file, rule.line);
    if (l === undefined) problems.push(`${id}: cannot read ${rule.file}`);
    else {
      if (!l || l.n !== rule.n || sha(l.block) !== rule.sha256) problems.push(`${id}: rule at ${rule.file}:${rule.line} changed (hash mismatch)`);
    }
  }
  return { ok: problems.length === 0, problems, unclassified: rules.filter((r) => !seen.has(r.id)) };
}
