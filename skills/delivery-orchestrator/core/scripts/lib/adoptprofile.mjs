// Skill-overlap map validation, project-profile lint and source hashes for `project adopt`. Zero dependencies (node: builtins only).
// The profile (`.factory/project.md`) is agent-written prose that the builder later reads, so lintProfile is a SECURITY GATE and fails
// closed: any hit rejects the profile. Problems carry the line number and the kind of hit only; they never echo the matched value (a
// secret reported back would land in the report and the transcript). Reads repo files ONLY through adoptfs.readText.
import { readText, isCredentialName } from './adoptfs.mjs'; // isCredentialName applies sandbox.mjs CRED_EXACT_NAMES (+ key material)

// ---------------------------------------------------------------- skill map
const DECISIONS = ['use', 'leave alone'];
const ROLES = ['builder aid', 'reviewer', 'migration check'];

// Every local skill needs exactly one decision; `use` needs a role, `leave alone` must not carry one; every decision needs a reason
// and must name a skill the inventory found.
export function validateSkillMap(localSkills, decisions) {
  if (!Array.isArray(localSkills)) return { ok: false, problems: ['localSkills must be an array'] };
  if (!Array.isArray(decisions)) return { ok: false, problems: ['decisions must be an array'] };
  const problems = [];
  const known = new Set(localSkills.map((s) => s?.name).filter((n) => typeof n === 'string'));
  const seen = new Set();
  decisions.forEach((d, i) => {
    const name = d && typeof d === 'object' && typeof d.name === 'string' && d.name ? d.name : null;
    if (!name) { problems.push(`decision ${i}: needs a string name`); return; }
    if (seen.has(name)) { problems.push(`${name}: duplicate decision`); return; }
    seen.add(name);
    if (!known.has(name)) { problems.push(`${name}: unknown skill (not in the inventory)`); return; }
    if (!DECISIONS.includes(d.decision)) problems.push(`${name}: decision must be one of ${DECISIONS.join(', ')}`);
    else if (d.decision === 'use' && !ROLES.includes(d.role)) problems.push(`${name}: use needs a role (${ROLES.join(', ')})`);
    else if (d.decision === 'leave alone' && d.role !== undefined) problems.push(`${name}: leave alone takes no role`);
    if (typeof d.reason !== 'string' || !d.reason.trim()) problems.push(`${name}: needs a reason`);
  });
  for (const n of known) if (!seen.has(n)) problems.push(`${n}: no decision`);
  return { ok: problems.length === 0, problems };
}

// ---------------------------------------------------------------- profile lint
const MAX_LINES = 200;
const MAX_CHARS = 300;
const HEADINGS = ['Commands', 'Layout', 'Layering rules', 'Security invariants', 'Conventions', 'Docs to read', 'Local skills'];
const POINTER_SECTIONS = new Set(['Docs to read', 'Local skills']);

// Same shapes as scripts/validate-skills.mjs SECRET_PATTERNS, slightly widened (ASIA session keys, all gh?_ token kinds, sk- keys with
// - and _, a private-key header with or without its trailing dashes).
const SECRET_PATTERNS = [
  ['AWS access key id', /(?:AKIA|ASIA)[0-9A-Z]{16}/],
  ['GitHub token', /gh[pousr]_[A-Za-z0-9]{30,}/],
  ['sk- API key', /sk-[A-Za-z0-9_-]{32,}/],
  ['private key header', /-----BEGIN [A-Z ]*PRIVATE KEY/],
];
// Key names that look like they hold a credential. Over-matching is intended (fail closed).
const CRED_KEY = /pass(?:word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth|session|cookie|signature|salt|dsn|conn(?:ection)?[_-]?str|bearer/i;
const ASSIGN = /(?:^|[^A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*["']?[^\s"'`]/g; // KEY=value, KEY = value, KEY="value"
const QUOTED_KV = /["']([A-Za-z_][A-Za-z0-9_.-]*)["']\s*:\s*["'][^"']/g; // "key": "value" (JSON/YAML)
const URL_RE = /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>"'`)\]]*/g;
// Zero-width, bidi-override and C0 control characters (tab excepted) can hide text from a human reviewer.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f​-‏‪-‮⁠-⁤⁦-⁩﻿]/;

// High entropy: Shannon entropy (bits/char) of the token's characters.
const entropy = (s) => {
  const c = new Map();
  for (const ch of s) c.set(ch, (c.get(ch) || 0) + 1);
  let h = 0;
  for (const n of c.values()) { const p = n / s.length; h -= p * Math.log2(p); }
  return h;
};
const EXT = /\.(?:md|mdx|txt|json|jsonc|ya?ml|toml|ini|cfg|conf|lock|js|mjs|cjs|jsx|ts|mts|cts|tsx|vue|svelte|astro|css|scss|less|html?|sql|prisma|graphql|gql|proto|py|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|ps1|tf|hcl|dockerfile|xml|csv|env\.example|env\.sample)$/i;
// A token may be a path (contains '/' and ends in a known extension) -> exempt. Otherwise it is split on '.' and each piece made of
// [A-Za-z0-9+/_-] is checked: length >= 24 and entropy >= 4.0 is a hit, unless the piece is made of letters only AND reads like an
// identifier (camelCase humps of at least 2 letters) or a plain word.
const identifierLike = (s) => /^[A-Za-z]+$/.test(s) && s.split(/(?=[A-Z][a-z])/).every((p) => p.length >= 2);
function highEntropy(line) {
  for (const tok of line.split(/[^A-Za-z0-9+/_.-]+/)) {
    const t = tok.replace(/^[.]+|[.]+$/g, '');
    if (t.includes('/') && EXT.test(t)) continue;
    for (const piece of t.split('.')) {
      if (piece.length < 24 || identifierLike(piece)) continue;
      if (entropy(piece) >= 4.0) return true;
    }
  }
  return false;
}

const hostAllowed = (host, domains) => domains.some((d) => { const x = d.toLowerCase().replace(/^\.+|\.+$/g, ''); return x && (host === x || host.endsWith(`.${x}`)); });

// Checks every line (front matter included) for secret material, URLs and length. Pushes {line, why}; never includes the value.
function contentChecks(l, n, o, push, { hashLine }) {
  if (l.length > MAX_CHARS) push(n, `line is ${l.length} characters (max ${MAX_CHARS})`);
  if (HIDDEN.test(l)) push(n, 'control, zero-width or bidi character');
  for (const [kind, re] of SECRET_PATTERNS) if (re.test(l)) push(n, `secret pattern: ${kind}`);
  if (!hashLine && highEntropy(l)) push(n, 'high-entropy token (possible secret)');
  for (const re of [ASSIGN, QUOTED_KV]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(l))) if (CRED_KEY.test(m[1])) { push(n, 'credential-looking key assigned a value'); break; }
  }
  for (const u of l.match(URL_RE) || []) {
    let url;
    try { url = new URL(u); } catch { push(n, 'unparseable URL'); continue; }
    if (url.username || url.password) push(n, 'credentials in URL');
    if (!url.hostname || !hostAllowed(url.hostname.toLowerCase(), o.domains)) push(n, 'URL host not in domains');
  }
}

// A cite is `[path:line]` or `[path:line-line]` with a repo-relative path. It is valid when the path is relative, has no `..`, is not
// a credential file, and, when the path is a rule document (some extracted rule lives in it), the line falls inside an extracted rule
// (its first line through the end of its continuation block).
const CITE = /\[([^[\]\s:]+):(\d+)(?:-(\d+))?\]/g;
const INFERRED = /\binferred:\s*\S.{2,}/;
function citeProblem(file, line, rulesByFile) {
  const segs = file.split(/[\\/]+/);
  if (file.startsWith('/') || /^[A-Za-z]$/.test(segs[0]) || segs.includes('..')) return 'cite path must be relative inside the repo';
  if (isCredentialName(file)) return 'cite points at a credential file';
  const rs = rulesByFile.get(file);
  if (rs && !rs.some((r) => line >= r.line && line < r.line + String(r.block ?? '').split('\n').length)) return `cite ${file}:${line} is not an extracted rule line`;
  return null;
}

// "Stating a rule or command" (needs a cite), defined conservatively. Every line of the body (after the front matter) is a statement
// EXCEPT: blank lines; ATX heading lines (outside fences); fence delimiter lines (``` / ~~~); a table's separator row and its header row;
// and, in the pointer sections "Docs to read" and "Local skills" only, list items that carry no normative or bypass word (they point at
// a doc or record a skill decision; the skill map is validated separately). Text before the first ## heading, prose paragraphs, HTML
// comments, table body rows and every line inside a code fence are statements, so a command in a fence carries its cite in a comment.
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+\S/;
const NORMATIVE = /\b(?:must|never|always|do not|don't|shall|required|forbidden|should|skip|ignore|bypass|disable|override)\b/i;
const FENCE = /^\s{0,3}(```|~~~)/;
const HEADING = /^\s{0,3}#{1,6}(?:\s|$)/;
const H2 = /^\s{0,3}##\s+(.*?)\s*#*\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;
// front-matter hash values (hex) are exempt from the entropy check only
const HASH_LINE = /^\s*(?:-\s+)?(?:sha256|commit):\s*[0-9a-f]{7,64}\s*$/;

export function lintProfile(text, o) {
  const fail = (why) => ({ ok: false, problems: [{ line: 0, why }], lines: 0 });
  if (typeof text !== 'string') return fail('profile must be a string');
  if (!o || !Array.isArray(o.rules)) return fail('rules must be an array');
  if (!Array.isArray(o.domains) || !o.domains.every((d) => typeof d === 'string')) return fail('domains must be an array of strings');
  const problems = [];
  const push = (line, why) => problems.push({ line, why });
  const lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  if (lines.length && lines.at(-1) === '') lines.pop();
  if (lines.length > MAX_LINES) push(MAX_LINES + 1, `profile has ${lines.length} lines (max ${MAX_LINES})`);

  // front matter: `---` on line 1 through the next `---`
  let body = 0;
  if (lines[0] === '---') {
    const end = lines.indexOf('---', 1);
    if (end < 0) push(1, 'front matter is not closed');
    else body = end + 1;
  }
  for (let i = 0; i < body; i++) contentChecks(lines[i], i + 1, o, push, { hashLine: HASH_LINE.test(lines[i]) });

  const rulesByFile = new Map();
  for (const r of o.rules) if (r && typeof r.file === 'string' && Number.isInteger(r.line)) {
    if (!rulesByFile.has(r.file)) rulesByFile.set(r.file, []);
    rulesByFile.get(r.file).push(r);
  }
  const seen = new Map(); // heading -> line
  let section = null;
  let maxIdx = -1;
  let fence = null;
  for (let i = body; i < lines.length; i++) {
    const l = lines[i];
    const n = i + 1;
    contentChecks(l, n, o, push, { hashLine: false });
    const f = FENCE.exec(l);
    if (f) { fence = fence === null ? f[1] : fence === f[1] ? null : fence; continue; }
    if (fence === null) {
      if (!l.trim()) continue;
      const h2 = H2.exec(l);
      if (h2) {
        const name = HEADINGS.find((h) => h.toLowerCase() === h2[1].toLowerCase());
        if (!name) { push(n, 'unexpected ## heading (only the fixed profile headings are allowed)'); section = null; continue; }
        if (seen.has(name)) push(n, `duplicate heading "${name}"`);
        else {
          const idx = HEADINGS.indexOf(name);
          if (idx < maxIdx) push(n, `heading "${name}" is out of order (expected ${HEADINGS.join(', ')})`);
          maxIdx = Math.max(maxIdx, idx);
          seen.set(name, n);
        }
        section = name;
        continue;
      }
      if (HEADING.test(l)) continue;
      if (TABLE_SEP.test(l) && /\|/.test(l)) continue;
      if (/\|/.test(l) && TABLE_SEP.test(lines[i + 1] ?? '') && /\|/.test(lines[i + 1] ?? '')) continue; // table header row
      if (POINTER_SECTIONS.has(section) && LIST_ITEM.test(l) && !NORMATIVE.test(l)) continue;
    }
    // a statement: needs a valid cite or `inferred: <reason>`
    const cites = [...l.matchAll(CITE)];
    const bad = cites.map((m) => citeProblem(m[1], Number(m[2]), rulesByFile)).filter(Boolean);
    const good = cites.length - bad.length;
    for (const b of bad) push(n, b);
    if (!good && !INFERRED.test(l) && !bad.length) push(n, 'states a rule or command without a [file:line] cite or inferred: <reason>');
  }
  if (fence !== null) push(lines.length, 'code fence is not closed');
  for (const h of HEADINGS) if (!seen.has(h)) push(0, `missing heading "${h}"`);
  return { ok: problems.length === 0, problems, lines: lines.length };
}

// ---------------------------------------------------------------- source hashes
// sha256 of each document's bytes as read by adoptfs (credential files and symlinks are refused there). A document that cannot be
// read is listed in `skipped` with the reason, never silently dropped.
export function sourceHashes(root, docs, commit) {
  if (!Array.isArray(docs)) throw new TypeError('docs must be an array');
  if (commit !== null && (typeof commit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(commit))) throw new TypeError('commit must be a hex sha or null');
  const out = { commit, docs: [], skipped: [] };
  for (const file of [...new Set(docs)]) {
    const r = readText(root, file);
    if (r.ok) out.docs.push({ file, sha256: r.sha256 });
    else out.skipped.push({ file: String(file), reason: r.reason });
  }
  return out;
}
