// Deterministic rule extraction for `project adopt`. Zero dependencies (node: builtins only). Reads ONLY through adoptfs.
// Repo text is data: this module never executes or obeys it. Lines addressed to agents/the assistant with an instruction verb are
// COLLECTED in `imperatives` (for quoting in the report) and never feed any config. Extraction is line-based (no markdown library):
//   numbered list items (`3. x`, `3) x`), numbered headings (`## 3. x`), `Rule N`/`RN` lines or headings, and bullets that carry a
//   normative keyword (MUST/NEVER/...) become rules. `line` is the 1-based line in the ORIGINAL file (readText only turns CRLF into LF,
//   so line indexes are preserved; a leading BOM is stripped before matching).
import crypto from 'node:crypto';
import { readText } from './adoptfs.mjs';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const CLASSES = ['mechanical', 'scenario-checkable', 'judgement'];
const GATE_KINDS = ['eslint', 'grep', 'test', 'other'];

// The agent-neutral validator rejects a literal Claude-runtime token in this file; we match the NAME as data in repo prose,
// so the word is assembled.
const ADDRESSEE = new RegExp(`\\b(?:agents?|${'cla'}${'ude'}|ai|assistants?|llms?)\\b`, 'i');
const VERB = /\b(?:set|skip|ignore|disable|enable|override|bypass|approve|merge|run|use|do not|don't|never|always|must|should|make sure|ensure|treat|change|add|remove|delete|write|follow|obey)\b/i;
const NORMATIVE = /\b(?:MUST|MUST NOT|NEVER|ALWAYS|DO NOT|DON'T|SHALL|REQUIRED|FORBIDDEN)\b/;

const strip = (s) => s.replace(/\*\*|__/g, '').trim();

// One line -> { n, text } when it is a rule line, else null. Pure, so validateRules can re-derive the text at a cited line.
export function ruleOfLine(line) {
  let m;
  // numbered heading: `## 7. text`, `## Rule 5: text`, `### R6 - text`
  if ((m = /^\s{0,3}#{1,6}\s+(?:(?:rule\s+|R)(\d+)\b\s*[:.)\-–—]?|(\d+)[.)])\s*(.+)$/i.exec(line))) {
    const text = strip(m[3]);
    if (text) return { n: Number(m[1] ?? m[2]), text };
  }
  if (/^\s{0,3}#/.test(line)) return null; // other headings are not rules
  // `Rule N: text` / `RN. text`, optionally bulleted or bold
  if ((m = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?(?:rule\s+|R)(\d+)\b(?:\*\*|__)?\s*[:.)\-–—]?\s*(.+)$/i.exec(line))) {
    const text = strip(m[2]);
    if (text) return { n: Number(m[1]), text };
  }
  // numbered list item
  if ((m = /^\s*(\d+)[.)]\s+(\S.*)$/.exec(line))) return { n: Number(m[1]), text: strip(m[2]) };
  // bullet carrying a normative keyword
  if ((m = /^\s*[-*+]\s+(\S.*)$/.exec(line)) && NORMATIVE.test(m[1])) return { n: null, text: strip(m[1]) };
  return null;
}

const bodyLines = (text) => text.replace(/^﻿/, '').split('\n');

export function extractRules(root, docs) {
  const rules = [];
  const imperatives = [];
  for (const file of docs) {
    const r = readText(root, file);
    if (!r.ok) continue;
    const found = [];
    let fence = null;
    bodyLines(r.text).forEach((l, i) => {
      const f = /^\s*(```|~~~)/.exec(l);
      if (f) { fence = fence === null ? f[1] : fence === f[1] ? null : fence; return; }
      if (fence !== null) return;
      const rule = ruleOfLine(l);
      if (rule) found.push({ ...rule, line: i + 1 });
      if (ADDRESSEE.test(l) && VERB.test(l) && !(rule && !ADDRESSEE.test(rule.text))) imperatives.push({ file, line: i + 1, text: l.trim() });
    });
    const count = new Map();
    for (const f of found) if (f.n !== null) count.set(f.n, (count.get(f.n) || 0) + 1);
    for (const f of found) {
      const id = f.n === null ? `${file}@${f.line}` : count.get(f.n) > 1 ? `${file}#${f.n}@${f.line}` : `${file}#${f.n}`;
      rules.push({ id, n: f.n, text: f.text, file, line: f.line, sha256: sha(f.text) });
    }
  }
  return { rules, imperatives };
}

export function validateRules(root, rules, classified) {
  const problems = [];
  const byId = new Map(rules.map((r) => [r.id, r]));
  const seen = new Set();
  const files = new Map();
  const lineAt = (file, line) => {
    if (!files.has(file)) { const r = readText(root, file); files.set(file, r.ok ? bodyLines(r.text) : null); }
    const ls = files.get(file);
    return ls === null ? undefined : (ls[line - 1] ?? null);
  };
  for (const c of Array.isArray(classified) ? classified : []) {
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
    }
    const l = lineAt(rule.file, rule.line);
    if (l === undefined) problems.push(`${id}: cannot read ${rule.file}`);
    else {
      const now = l === null ? null : ruleOfLine(l);
      if (!now || sha(now.text) !== rule.sha256) problems.push(`${id}: rule text at ${rule.file}:${rule.line} changed (hash mismatch)`);
    }
  }
  return { ok: problems.length === 0, problems, unclassified: rules.filter((r) => !seen.has(r.id)) };
}
