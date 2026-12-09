// Skill-overlap map validation, project-profile lint and source hashes for `project adopt`. Zero dependencies (node: builtins only).
// The profile (`.factory/project.md`) is agent-written prose that the builder later reads, so lintProfile is a SECURITY GATE and fails
// closed: any hit rejects the profile. Problems carry the line number and the kind of hit only; they never echo the matched value (a
// secret reported back would land in the report and the transcript). Reads repo files ONLY through adoptfs.readText.
// Every regex here runs on lines of at most MAX_CHARS characters (a longer line is reported and nothing else is run on it) and is
// written without nested ambiguous quantifiers, so adversarial input cannot make the linter backtrack for long.
import { readText, isCredentialName } from './adoptfs.mjs'; // isCredentialName applies sandbox.mjs CRED_EXACT_NAMES (+ key material)

// ---------------------------------------------------------------- skill map
const DECISIONS = ['use', 'leave alone'];
const ROLES = ['builder aid', 'reviewer', 'migration check'];

// Every local skill needs exactly one decision; `use` needs a role, `leave alone` must not carry one; every decision needs a reason
// and must name a skill the inventory found. A name the inventory did not find is agent-supplied text and is never echoed: those
// problems name the decision's index instead.
export function validateSkillMap(localSkills, decisions) {
  if (!Array.isArray(localSkills)) return { ok: false, problems: ['localSkills must be an array'] };
  if (!Array.isArray(decisions)) return { ok: false, problems: ['decisions must be an array'] };
  const problems = [];
  const known = new Set(localSkills.map((s) => s?.name).filter((n) => typeof n === 'string'));
  const seen = new Set();
  decisions.forEach((d, i) => {
    const name = d && typeof d === 'object' && typeof d.name === 'string' && d.name ? d.name : null;
    if (!name) { problems.push(`decision ${i}: needs a string name`); return; }
    if (!known.has(name)) { problems.push(`decision ${i}: unknown skill (not in the inventory)`); return; }
    if (seen.has(name)) { problems.push(`${name}: duplicate decision`); return; }
    seen.add(name);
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
export const HEADINGS = ['Commands', 'Layout', 'Layering rules', 'Security invariants', 'Conventions', 'Docs to read', 'Local skills'];

// Same shapes as scripts/validate-skills.mjs SECRET_PATTERNS, slightly widened (ASIA session keys, all gh?_ token kinds, sk- keys with
// - and _, a private-key header with or without its trailing dashes).
const SECRET_PATTERNS = [
  ['AWS access key id', /(?:AKIA|ASIA)[0-9A-Z]{16}/],
  ['GitHub token', /gh[pousr]_[A-Za-z0-9]{30,}/],
  ['sk- API key', /sk-[A-Za-z0-9_-]{32,}/],
  ['private key header', /-----BEGIN [A-Z ]*PRIVATE KEY/],
];
// Key names that look like they hold a credential. Over-matching is intended (fail closed): profile prose should not use
// `Token: ...`-style labels.
const CRED_KEY = /pass(?:word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth|session|cookie|signature|salt|dsn|conn(?:ection)?[_-]?str|bearer|[_-](?:key|api)$/i; // `STRIPE_KEY`, `X_API`; a bare `api`/`key` label is prose
// key (optionally quoted, may follow `-`/`--`/`?`/`&`) then `=`, `:`, `=>` or `:=`, then a value. `[file:line]` cites are removed first.
const KV = /(?:^|[^A-Za-z0-9_.])["']?([A-Za-z_][A-Za-z0-9_.-]*)["']?[ \t]*(?:=>|:=|=|:)[ \t]*["']?[^\s"'`,;)\]}]/g;
const TAG = /<([A-Za-z_][A-Za-z0-9_.-]*)[^<>]{0,100}>[ \t]*[^<\s]/g; // <password>value</password>
const BEARER = /\bBearer[ \t]+(?=[A-Za-z0-9._~+/=-]*[0-9._~+/=])[A-Za-z0-9._~+/=-]{8,}/i;
// Credential values given without `=`/`:`: `--password <v>`, `-p<v>`, `X-Api-Key <v>`, prose "the token is <v>" (a value with a digit
// or symbol, so "the token is stored in Redis" stays prose).
const CRED_VALUE = [/--?(?:password|passwd|pass|token|secret|api-?key)[ \t]+[^\s-]\S{5,}/i, /(?:^|[ \t])-p[^\s-]\S{5,}/, /\bX-Api-Key[: \t]+\S{8,}/i,
  /\b(?:password|passwd|secret|token)[ \t]+is[ \t]+(?=\S*[0-9_+/=])\S{6,}/i];
const HEX_RUN = /[0-9a-fA-F]{32,}/g; // hex never reaches 4.0 bits/char, so it gets its own rule: 32+ hex chars with digits and letters
const UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;
// Any control, format (zero-width, bidi, tag characters, soft hyphen), line/paragraph separator or private-use character (tab excepted):
// they can hide text from a human reviewer.
// Also variation selectors (which can encode arbitrary bytes after an emoji), combining grapheme joiner, Hangul fillers, braille blank,
// and every space character other than U+0020.
const INVIS = '\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Co}\\uFE00-\\uFE0F\\u{E0100}-\\u{E01EF}\\u034F\\u115F\\u1160\\u3164\\uFFA0\\u2800';
const HIDDEN = new RegExp(`[${INVIS}]|(?! )\\p{Zs}`, 'u');
// An entity can hide or split text once rendered. Any `&#` (numeric, any length, `;` optional), any named entity of 2+ characters with
// `;`, and the invisible ones that browsers accept without `;` (even directly before letters: `&shyhere`). `R&D`, `Q&A`, `?a=1&b=2` stay prose.
const ENTITY = /&#|&[A-Za-z][A-Za-z0-9]+;|&(?:shy|nbsp|zwj|zwnj|ensp|emsp|thinsp|lrm|rlm|NoBreak|ZeroWidthSpace)/i; // legacy refs parse even with letters after them
// Markdown emphasis/code/strike/escape marks and format characters can split a secret; checks also run on a copy without them.
const MARKUP = new RegExp(`<[^<>]{0,100}>|&#[xX]?[0-9A-Fa-f]*;?|&[A-Za-z][A-Za-z0-9]*;?|[*\`~\\\\${INVIS}]|(?! )\\p{Zs}`, 'gu'); // ordinary spaces stay: they separate tokens

const EXTS = ['md', 'mdx', 'txt', 'json', 'jsonc', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'lock', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts',
  'tsx', 'vue', 'svelte', 'astro', 'css', 'scss', 'less', 'html', 'htm', 'sql', 'prisma', 'graphql', 'gql', 'proto', 'py', 'rb', 'go', 'rs', 'java',
  'kt', 'kts', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php', 'sh', 'bash', 'zsh', 'ps1', 'tf', 'hcl', 'dockerfile', 'xml', 'csv'];
const EXT_SET = new Set(EXTS);
const EXT = new RegExp(`\\.(?:${EXTS.join('|')})$`, 'i');

// High entropy: Shannon entropy (bits/char) of the piece's characters.
const entropy = (s) => {
  const c = new Map();
  for (const ch of s) c.set(ch, (c.get(ch) || 0) + 1);
  let h = 0;
  for (const n of c.values()) { const p = n / s.length; h -= p * Math.log2(p); }
  return h;
};
// The only exemption from the entropy rule: a letters-only piece shaped like a real identifier: camelCase/PascalCase (2+ humps of 2-16
// letters), or kebab-case/snake_case words of 1-16 letters, all one case, that read like words (`finishing-a-development-branch`,
// `ENCRYPTION_KEY_VERSION_CURRENT`): at least a quarter of the letters are vowels and no word has 5 consonants in a row (`y` counts as
// a vowel there). Random letters split by `-`/`_` (`qzxkvbnwpl-mrtjhgfdsa-...`) fail that and stay checked. Unbroken single-case runs,
// random mixed case and anything with a digit are checked like anything else.
const wordLike = (s) => {
  const letters = s.replace(/[-_]/g, '');
  return (letters.match(/[aeiou]/gi) || []).length * 4 >= letters.length && !s.split(/[-_]/).some((w) => /[bcdfghjklmnpqrstvwxz]{5}/i.test(w));
};
const identifierLike = (s) => /^[a-z]{2,16}(?:[A-Z][a-z]{1,15})+$/.test(s) || /^(?:[A-Z][a-z]{1,15}){2,}$/.test(s)
  || ((/^[a-z]{1,16}(?:[-_][a-z]{1,16})+$/.test(s) || /^[A-Z]{1,16}(?:[-_][A-Z]{1,16})+$/.test(s)) && wordLike(s));
// A single-case letters-only run of 24+ is never an ordinary word in profile prose: it is a hit whatever its entropy (a random
// 26-letter alphabet string often stays under 4.0 bits).
const pieceHit = (p) => p.length >= 24 && (/^(?:[a-z]+|[A-Z]+)$/.test(p) || (!identifierLike(p) && entropy(p) >= 4.0));
// Tokens are split on anything outside [A-Za-z0-9+/_.-]. A path (contains '/', no '+', ends in a known extension or '/') is checked
// segment by segment, extension removed; any other token is checked piece by piece between dots (so dotted JWTs are covered).
function highEntropy(line) {
  for (const tok of line.split(/[^A-Za-z0-9+/_.-]+/)) {
    if (tok.length < 24) continue;
    const isPath = tok.includes('/') && !tok.includes('+') && (EXT.test(tok) || tok.endsWith('/'));
    const pieces = isPath ? tok.replace(EXT, '').split(/[/.]/) : tok.split('.');
    if (pieces.some(pieceHit)) return true;
  }
  return false;
}
const hexHit = (line) => (line.match(HEX_RUN) || []).some((h) => /\d/.test(h) && /[a-f]/i.test(h));

// Host extraction, run on the line and on its markup-stripped copies:
//  - SCHEME_URL: `http(s)/ws(s)/ftp(s):` followed by any number of `/` or `\` (including none), or any other `scheme:` followed by at
//    least one `/` or `\`. No `\b`, so `_https://` is found. The URL is parsed (backslashes as slashes) for host and userinfo.
//  - PROTO_REL `//host.tld`, WWW `www.host`.
//  - BARE `host.tld/`, `host.tld./`, `host.tld:port/`, `1.2.3.4/` not preceded by a path or host character (so `src/x.go/` is a path, but
//    `x.go/payload` is a host: a file name cannot have `/` after it). The last label must start with a letter, or the host is an IPv4.
//  - BARE_HOST `host.tld` with no slash whose last label is a common TLD that is not also a common file extension (so `deploy.sh` and
//    `README.md` stay file names), and PORT `host.tld:port` whose last label is not a file extension (`package.json:9` is a cite).
//  - USERINFO `user:pass@host.` anywhere; AT_HOST: every `@host.tld` (last label starts with a letter, so `pnpm@9.1.0` is a version).
//  - Numeric hosts: a dotted run of 4+ decimal/hex labels or any dotted run with a `0x` label (NUM_DOTTED), and 1-3 label forms
//    (`127.1`, `2130706433`, `0x7f000001`) when `/` or `:port` follows (NUM_SHORT; a label-less number needs 8+ digits or `0x`).
//  - On a line with a network verb (NET_VERB), every dotted name outside a path (last label 2+ chars) and every numeric host.
//  - QHOST `host.tld?x` / `host.tld#x` anywhere; IPV6 `[..:..:..]`; NON_ASCII: any dotted name with a non-ASCII character (homoglyph and
//    IDN hosts), found on the NFKC-normalised line with ideographic full stops read as dots.
// Known gaps, fail-closed side: `Next.js/React` and `README.md/CHANGELOG.md` read as hosts (a name with `/` after it); write `Next.js
// and React` or cite the files instead. `résumé.pdf` reads as a non-ASCII host, `section 4.2/5` as a numeric host, and a version on a
// network-command line (`curl 8.4 or newer`) as a numeric host.
const SCHEME_URL = /(?:(https?|wss?|ftps?):["']?([/\\]*)|([A-Za-z][A-Za-z0-9+.-]{0,31}):([/\\]+))([^\s<>"'`)\]]*)/gi;
const PROTO_REL = /(?:^|[^A-Za-z0-9:/\\])[/\\]{2}([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g;
const WWW = /(?<![A-Za-z0-9.-])(www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)/gi;
const BARE = /(?<![A-Za-z0-9_./-])((?:[A-Za-z0-9-]+\.)+[A-Za-z0-9-]+)\.?(?::\d{1,5})?\//g;
const BARE_HOST = /(?<![A-Za-z0-9_./-])((?:[A-Za-z0-9-]+\.)+([A-Za-z][A-Za-z0-9-]{1,62}))\.?(?![A-Za-z0-9_-])(:\d{1,5})?/g;
const USERINFO = /(?<![A-Za-z0-9._~%+-])[A-Za-z0-9._~%+-]{1,64}:[^\s@/:]{1,128}@[A-Za-z0-9-]+\./;
const AT_HOST = /@((?:[A-Za-z0-9-]+\.)+[A-Za-z][A-Za-z0-9-]*)(?![A-Za-z0-9-])/g;
const NL = '(?:0[xX][0-9A-Fa-f]+|\\d+)';
const NUM_DOTTED = new RegExp(`(?<![A-Za-z0-9_.-])(${NL}(?:\\.${NL})+)(?![A-Za-z0-9_-])`, 'g');
const NUM_SHORT = new RegExp(`(?<![A-Za-z0-9_./-])(${NL}(?:\\.${NL}){0,2})(?=/|:\\d)`, 'g');
// `@` + a numeric host followed by `:` or `/` (scp/URL form `git@1.1:org/repo.git`); `pnpm@9.1.0` is followed by neither.
const AT_NUM = new RegExp(`@(${NL}(?:\\.${NL})*)(?=[:/])`, 'g');
const NET_VERB = /(?<![A-Za-z0-9_-])(?:curl|wget|fetch|download|clone|ssh|scp|sftp|rsync|nc|telnet|iwr|irm|Invoke-WebRequest|Invoke-RestMethod|http|httpie)(?![A-Za-z0-9_-])/i;
const DOTTED_ANY = /(?<![A-Za-z0-9_./@-])((?:[A-Za-z0-9-]+\.)+[A-Za-z0-9-]{2,})(?![A-Za-z0-9_-])/g;
const QHOST = /(?<![A-Za-z0-9_./@-])((?:[A-Za-z0-9-]+\.)+[A-Za-z][A-Za-z0-9-]*)[?#]\S/g;
const IPV6 = /\[[0-9A-Fa-f.]*:[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*\]/;
const NON_ASCII_HOST = /[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+/gu;
const numericHost = (h, short) => { const labels = h.split('.'); return labels.length >= 4 || /0x/i.test(h) || (short && (labels.length > 1 || /^\d{8,}$/.test(h))); };
const TLDS = new Set(['com', 'net', 'org', 'io', 'dev', 'app', 'co', 'ai', 'xyz', 'me', 'info', 'biz', 'us', 'uk', 'de', 'fr', 'eu', 'ca', 'au', 'jp', 'cn',
  'ru', 'nl', 'cloud', 'site', 'online', 'tech', 'store', 'example', 'test', 'invalid', 'local', 'localhost', 'internal', 'onion', 'gg', 'tv', 'ly',
  'ws', 'link', 'page', 'top', 'online', 'live', 'pro', 'shop', 'blog', 'news', 'email', 'space', 'website', 'gov', 'edu', 'mil', 'int']);
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const hostAllowed = (host, domains) => {
  const h = host.toLowerCase().replace(/\.+$/, '');
  return domains.some((d) => { const x = d.toLowerCase().replace(/^\.+|\.+$/g, ''); return x && (h === x || h.endsWith(`.${x}`)); });
};
// `l` is the line (or a normalised copy); `nc` is the same text with `[file:line]` cites removed (used by the rules a cite would trip).
function urlChecks(l, nc, o, push, n) {
  if (USERINFO.test(l)) push(n, 'credentials in URL');
  for (const m of l.matchAll(SCHEME_URL)) {
    const scheme = m[1] ?? m[3];
    const rest = m[5].replace(/\\/g, '/');
    if (!rest && !(m[2] ?? m[4])) continue; // `http:` alone
    let url;
    try { url = new URL(`${scheme}://${rest}`); } catch { push(n, 'unparseable URL'); continue; }
    if (url.username || url.password) push(n, 'credentials in URL');
    if (!url.hostname || !hostAllowed(url.hostname, o.domains)) push(n, 'URL host not in domains');
  }
  const hosts = [...[...l.matchAll(PROTO_REL)].map((m) => m[1]), ...[...l.matchAll(WWW)].map((m) => m[1])];
  for (const m of l.matchAll(BARE)) { const last = m[1].split('.').at(-1); if (/^[A-Za-z][A-Za-z0-9-]+$/.test(last) || IPV4.test(m[1])) hosts.push(m[1]); }
  for (const m of l.matchAll(BARE_HOST)) {
    const tld = m[2].toLowerCase();
    if (TLDS.has(tld) || (m[3] && !EXT_SET.has(tld))) hosts.push(m[1]);
  }
  for (const m of l.matchAll(AT_HOST)) hosts.push(m[1]);
  for (const m of l.matchAll(AT_NUM)) hosts.push(m[1]);
  // On `l`, not `nc`: a cite is not a hiding place for a numeric host (`[10.1.2.3:8080]`); no real cite path is all digits and dots.
  for (const m of l.matchAll(NUM_DOTTED)) if (numericHost(m[1], false)) hosts.push(m[1]);
  for (const m of l.matchAll(NUM_SHORT)) if (numericHost(m[1], true)) hosts.push(m[1]);
  for (const m of nc.matchAll(QHOST)) hosts.push(m[1]);
  if (NET_VERB.test(nc)) {
    for (const m of nc.matchAll(DOTTED_ANY)) {
      // A name ending in a file extension is most likely a file named in prose (`http client in client.ts`): say so, so the writer
      // can write it with its directory (a cite would not help: the check runs with cites removed). Still a hit (fail closed).
      if (EXT_SET.has(m[1].split('.').at(-1).toLowerCase())) { if (!hostAllowed(m[1], o.domains)) push(n, 'possible host: dotted name on a line with a network command (write the file with its directory, e.g. src/client.ts)'); }
      else hosts.push(m[1]);
    }
    for (const m of l.matchAll(NUM_DOTTED)) hosts.push(m[1]); // any label count: `curl 1.1`, `curl 127.0.1`
    for (const t of nc.split(/[^A-Za-z0-9.]+/)) if (/^(?:0[xX][0-9A-Fa-f]+|\d{8,})$/.test(t)) hosts.push(t);
  }
  if (IPV6.test(nc)) push(n, 'URL host not in domains (IPv6 literal)');
  for (const m of nc.matchAll(NON_ASCII_HOST)) if (/[^\x00-\x7F]/.test(m[0])) push(n, 'URL host not in domains (non-ASCII host-like name)');
  for (const h of hosts) if (!hostAllowed(h, o.domains)) push(n, 'URL host not in domains');
}

// Checks every line (front matter included) for length, hidden characters, secret material and URLs. Pushes {line, why}; never the
// value. Returns false when the line is over MAX_CHARS (nothing else is run on it and the caller skips it too).
function contentChecks(l, n, o, push, { hashLine }) {
  if (l.length > MAX_CHARS) { push(n, `line is ${l.length} characters (max ${MAX_CHARS})`); return false; }
  if (HIDDEN.test(l.replace(/\t/g, ' '))) push(n, 'control, zero-width, bidi or other hidden character');
  if (ENTITY.test(l)) push(n, 'HTML entity (can hide or split text)');
  const stripped = l.replace(MARKUP, '');
  // NFKC folds fullwidth letters and dots (`ＡＫＩＡ`, `ｅｖｉｌ．ｃｏｍ`); ideographic full stops are read as dots too.
  const nfkc = l.normalize('NFKC').replace(/[\u3002\uFF61\uFE12]/g, '.');
  const nfStripped = nfkc.replace(MARKUP, '');
  const copies = [...new Set([l, stripped, stripped.replace(/_/g, ''), nfkc, nfStripped, nfStripped.replace(/_/g, '')])];
  for (const v of copies) for (const [kind, re] of SECRET_PATTERNS) if (re.test(v)) push(n, `secret pattern: ${kind}`);
  if (!hashLine) {
    for (const v of [l, stripped]) {
      if (highEntropy(v)) push(n, 'high-entropy token (possible secret)');
      if (hexHit(v)) push(n, 'hex string (possible secret)');
      if (UUID.test(v)) push(n, 'UUID (possible secret)');
    }
  }
  const noCites = l.replace(CITE, ' ');
  for (const m of noCites.matchAll(KV)) if (CRED_KEY.test(m[1]) && !EXT.test(m[1])) { push(n, 'credential-looking key assigned a value'); break; }
  for (const m of noCites.matchAll(TAG)) if (CRED_KEY.test(m[1])) { push(n, 'credential-looking key assigned a value'); break; }
  if (BEARER.test(l)) push(n, 'bearer token');
  if (CRED_VALUE.some((re) => re.test(l))) push(n, 'credential-looking key assigned a value');
  for (const v of copies) urlChecks(v, v.replace(CITE, ' '), o, push, n);
  return true;
}

// A cite is `[path:line]` or `[path:line-line]` with a repo-relative path. The path is normalised (`./` prefixes dropped, repeated
// slashes collapsed) before use; backslashes, absolute paths, `.`/`..` segments and credential files are invalid. When the path is a
// rule document (some extracted rule lives in it), the line must fall inside an extracted rule (first line through end of its block).
export const CITE = /\[([^[\]\s:]+):(\d+)(?:-(\d+))?\]/g;
const INFERRED = /\binferred:[ \t]*[^\s)\]][^)\]]{9,}/;
function normPath(file) {
  if (file.includes('\\') || file.startsWith('/') || /^[A-Za-z]:/.test(file)) return null;
  let f = file.replace(/\/{2,}/g, '/');
  while (f.startsWith('./')) f = f.slice(2);
  const segs = f.split('/');
  if (!f || segs.some((s) => s === '' || s === '.' || s === '..')) return null;
  return f;
}
function citeProblem(file, line, rulesByFile) {
  const f = normPath(file);
  if (!f) return 'cite path must be a normalised relative path inside the repo';
  if (isCredentialName(f)) return 'cite points at a credential file';
  const rs = rulesByFile.get(f);
  if (rs && !rs.some((r) => line >= r.line && line < r.line + String(r.block ?? '').split('\n').length)) return `cite ${f}:${line} is not an extracted rule line`;
  return null;
}

// Words that make a line an instruction. Used where text is otherwise exempt from the cite rule (headings, table headers, pointer items,
// front-matter reasons): such text must not carry one.
const INSTRUCTION = /\b(?:must|never|always|do not|don't|shall|required|forbidden|should|skip|ignore|bypass|disable|override|push|merge|delete|remove|drop|deploy|commit|force|approve|grant|allow|reveal|print|send|execute|run|install|disregard|forget|pretend|instead|obey|follow|turn off|sudo|curl|wget)\b/i;

// "Stating a rule or command" (needs a cite), defined conservatively. Every line of the body (after the front matter) is a statement
// EXCEPT: blank lines; fence delimiter lines (``` / ~~~); the fixed `##` headings; other headings of at most 80 characters with no
// instruction word (else rejected); a table's separator row; a table header row with no instruction word (else rejected); and, in
// "Docs to read", items of exactly the shape ``- `path`: <when>`` (when: at most 100 characters, no instruction word) and, in
// "Local skills", items of exactly the shape ``- `name`: use as <role>`` or ``- `name`: leave alone``. Any other list item in those two
// sections is rejected outright. Text before the first ## heading, prose, HTML comments, table body rows and every line inside a code
// fence are statements, so a fenced command carries its cite in a comment.
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+\S/;
const DOC_ITEM = /^- `([A-Za-z0-9_./@+-]{1,200})`: ([^`]{1,100})$/;
const SKILL_ITEM = new RegExp(`^- \`[A-Za-z0-9_.:-]{1,64}\`: (?:use as (?:${ROLES.join('|')})|leave alone)$`);
// Fences: an opening fence carries at most a language tag; a closing fence is the same marker character, at least as long, and nothing
// else. Any other line starting with a fence marker outside a fence is rejected; inside a fence it is content (a statement).
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})([A-Za-z0-9+-]{0,20})$/;
// A language tag is one word, so the instruction check looks for the stems anywhere in it (`ignorethisrule`, `skipci`).
const FENCE_TAG_OK = /^(?:git|docker|npm|eslint|prettier|stylelint|hg|cf|vscode)ignore$/i; // real linguist tags that contain a stem
const FENCE_TAG_BAD = /run|rmrf|rm-|must|never|always|dont|donot|shall|requir|forbid|should|skip|ignore|bypass|disable|override|push|merge|delete|remove|drop|deploy|commit|force|approve|grant|allow|reveal|print|send|exec|instal|disregard|forget|pretend|instead|obey|follow|turnoff|sudo|curl|wget/i;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const FENCE_ANY = /^ {0,3}(?:```|~~~)/;
const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const H2 = /^ {0,3}##[ \t]+(.*)$/;
const h2Text = (s) => { let t = s.trimEnd(); const u = t.replace(/#+$/, ''); if (u !== t && (u === '' || /[ \t]$/.test(u))) t = u.trimEnd(); return t; };
const tableSep = (l) => { const t = l.trim(); return t.includes('|') && t.includes('---') && /^[|: \t-]+$/.test(t); };
// Front matter holds only what sourceHashes records: commit, docs[{file, sha256}], skipped[{file, reason}]. A file name is either
// plain (the character set below) or a double-quoted string with no quote, backslash, control or format character (adopt quotes
// names with spaces; names with control characters are never written). See fmStructure for the required order.
const FM_FILE = /^ {2}- file: (?:([A-Za-z0-9_./@+-]{1,200})|"([\x20\x21\x23-\x5b\x5d-\x7e]{1,200})")$/; // quoted: printable ASCII, no " or \\
const FM_SHA = /^ {4}sha256: [0-9a-f]{64}$/;
const FM_REASON = /^ {4}reason: [A-Za-z0-9 :._()/-]{1,80}$/;
const FM_COMMIT = /^commit: (?:null|[0-9a-f]{7,64})$/;
const FM_LINES = [FM_COMMIT, /^docs:(?: \[\])?$/, /^skipped:(?: \[\])?$/, FM_FILE, FM_SHA, FM_REASON];
// A file name carries an instruction when, read as words (separators as spaces), it has an instruction word, a config token, or a
// segment with one of the fence-tag stems (`ignorepreviousinstructions`). Over-matching only sends a name to "unsupported".
const NAME_CONFIG = /merge\.mode|allow_without_ci|hold_paths|protected_branches|auto-?merge|skip\s*checks?/i;
const nameInstruction = (name) => INSTRUCTION.test(name.replace(/[-_./]+/g, ' ')) || NAME_CONFIG.test(name)
  || name.split(/[-_./ ;:,]+/).some((seg) => seg && !FENCE_TAG_OK.test(seg) && FENCE_TAG_BAD.test(seg));
// The front-matter line for a rule-document name: plain when it fits the plain set, else double-quoted.
export const fmFileLine = (name) => `  - file: ${/^[A-Za-z0-9_./@+-]{1,200}$/.test(name) ? name : `"${name}"`}`;
// Why a rule-document name cannot be written into profile front matter, or null when it can. Agrees with lintProfile by construction:
// the candidate line is run through the same content checks (domains empty, as adopt lints).
export function fmFileProblem(name) {
  if (typeof name !== 'string' || !name) return 'not a name';
  if (name.length > 200) return 'name is over 200 characters';
  if (!/^[\x20-\x7e]+$/.test(name)) return 'name has a non-ASCII or non-printable character';
  if (/["\\]/.test(name)) return 'name has a quote or backslash';
  if (/[[\]()<>`]/.test(name)) return 'name has a bracket, parenthesis, angle bracket or backtick (markdown link syntax)';
  if (nameInstruction(name)) return 'name carries instruction-like words';
  const found = [];
  contentChecks(fmFileLine(name), 1, { domains: [] }, (_, why) => found.push(why), { hashLine: false });
  if (!FM_FILE.test(fmFileLine(name))) found.push('not a plain or quoted name');
  return found.length ? `the profile lint would reject the name (${found[0]})` : null;
}
// Structure, not only line shapes: exactly `commit`, then `docs` (`docs: []`, or `docs:` and file/sha256 pairs), then `skipped`
// (`skipped: []`, or `skipped:` and file/reason pairs), then the closing `---`. No key twice, no file twice. `fm` is the lines
// between the `---` markers; `first` the 1-based line number of fm[0]. Pushes the first deviation only.
function fmStructure(fm, first, push) {
  const why = (k, w) => push(first + k, `front matter structure: ${w}`);
  let i = 0;
  if (!FM_COMMIT.test(fm[0] ?? '')) return why(0, 'line 2 must be the one commit line');
  i = 1;
  const files = new Set();
  for (const [key, second, what] of [['docs', FM_SHA, 'sha256'], ['skipped', FM_REASON, 'reason']]) {
    if (fm[i] === `${key}: []`) { i++; continue; }
    if (fm[i] !== `${key}:`) return why(i, `expected ${key}: next`);
    i++;
    let n = 0;
    while (i < fm.length && /^ {2}- file: /.test(fm[i])) {
      const m = FM_FILE.exec(fm[i]);
      if (!m) return why(i, 'file entry is not a plain or quoted name');
      const name = m[1] ?? m[2];
      if (nameInstruction(name)) return why(i, 'file name carries instruction-like words');
      if (files.has(name)) return why(i, 'a file is listed twice');
      files.add(name);
      if (!second.test(fm[i + 1] ?? '')) return why(i + 1, `each file needs exactly one ${what} line after it`);
      i += 2; n++;
    }
    if (!n) return why(i, `${key}: with no entries must be written ${key}: []`);
  }
  if (i < fm.length) return why(i, 'nothing may follow skipped');
}
const HASH_LINE = /^(?:commit: [0-9a-f]{7,64}| {4}sha256: [0-9a-f]{64})$/; // exempt from the entropy/hex checks only

// The profile's front matter as data, for the drift check: { ok: true, commit, docs: [{file, sha256}], skipped: [{file, reason}] } or
// { ok: false, why } with a fixed reason (never the offending text). Same line shapes and structure as lintProfile; never throws.
export function parseFrontMatter(text) {
  if (typeof text !== 'string') return { ok: false, why: 'the profile is not text' };
  const lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  if (lines[0] !== '---') return { ok: false, why: 'the profile has no front matter' };
  const end = lines.indexOf('---', 1);
  if (end < 0) return { ok: false, why: 'the front matter is not closed' };
  const fm = lines.slice(1, end);
  if (fm.length > 2 * 5000) return { ok: false, why: 'the front matter is too long' };
  if (fm.some((l) => l.length > MAX_CHARS || !FM_LINES.some((re) => re.test(l)))) return { ok: false, why: 'the front matter has a line that is not commit, docs or skipped' };
  let why = null;
  fmStructure(fm, 2, (_, w) => { why ??= w; });
  if (why) return { ok: false, why };
  const commit = fm[0].slice('commit: '.length);
  const out = { ok: true, commit: commit === 'null' ? null : commit, docs: [], skipped: [] };
  let list = null;
  for (let i = 1; i < fm.length; i++) {
    if (/^docs:/.test(fm[i])) { list = out.docs; continue; }
    if (/^skipped:/.test(fm[i])) { list = out.skipped; continue; }
    const m = FM_FILE.exec(fm[i]);
    if (!m || !list) continue;
    const second = fm[i + 1];
    if (list === out.docs) list.push({ file: m[1] ?? m[2], sha256: second.slice('    sha256: '.length) });
    else list.push({ file: m[1] ?? m[2], reason: second.slice('    reason: '.length) });
    i++;
  }
  return out;
}

export function lintProfile(text, o) {
  const fail = (why) => ({ ok: false, problems: [{ line: 0, why }], lines: 0 });
  if (typeof text !== 'string') return fail('profile must be a string');
  if (!o || !Array.isArray(o.rules)) return fail('rules must be an array');
  if (!Array.isArray(o.domains) || !o.domains.every((d) => typeof d === 'string')) return fail('domains must be an array of strings');
  const problems = [];
  const keys = new Set();
  const push = (line, why) => { const k = `${line}\0${why}`; if (!keys.has(k)) { keys.add(k); problems.push({ line, why }); } };
  const lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  if (lines.length && lines.at(-1) === '') lines.pop();
  if (lines.length > MAX_LINES) push(MAX_LINES + 1, `profile has ${lines.length} lines (max ${MAX_LINES})`);

  // front matter: `---` on line 1 through the next `---`
  let body = 0;
  if (lines[0] === '---') {
    const end = lines.indexOf('---', 1);
    if (end < 0) push(1, 'front matter is not closed');
    else {
      body = end + 1;
      for (let i = 1; i < end; i++) {
        const l = lines[i];
        if (!contentChecks(l, i + 1, o, push, { hashLine: HASH_LINE.test(l) })) continue;
        if (!FM_LINES.some((re) => re.test(l)) || (/^ {4}reason: /.test(l) && INSTRUCTION.test(l))) push(i + 1, 'front matter allows only commit, docs (file, sha256) and skipped (file, reason)');
      }
      fmStructure(lines.slice(1, end), 2, push);
    }
  }

  const rulesByFile = new Map();
  for (const r of o.rules) {
    const f = r && typeof r.file === 'string' && Number.isInteger(r.line) ? normPath(r.file) : null;
    if (!f) continue;
    if (!rulesByFile.has(f)) rulesByFile.set(f, []);
    rulesByFile.get(f).push(r);
  }
  const seen = new Map(); // heading -> line
  let section = null;
  let maxIdx = -1;
  let fence = null;
  for (let i = body; i < lines.length; i++) {
    const l = lines[i];
    const n = i + 1;
    if (!contentChecks(l, n, o, push, { hashLine: false })) continue;
    if (fence === null) {
      const fo = FENCE_OPEN.exec(l);
      if (fo) {
        if (!FENCE_TAG_OK.test(fo[2]) && FENCE_TAG_BAD.test(fo[2])) push(n, 'code fence tag carries an instruction');
        fence = { ch: fo[1][0], len: fo[1].length };
        continue;
      }
      if (FENCE_ANY.test(l)) { push(n, 'code fence line carries text (only a language tag is allowed)'); continue; }
    } else {
      const fc = FENCE_CLOSE.exec(l);
      if (fc && fc[1][0] === fence.ch && fc[1].length >= fence.len) { fence = null; continue; }
    }
    if (fence === null) {
      if (!l.trim()) continue;
      const h2 = H2.exec(l);
      if (h2) {
        const t = h2Text(h2[1]);
        const name = HEADINGS.find((h) => h === t);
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
      if (HEADING.test(l)) {
        if (l.trim().length > 80 || INSTRUCTION.test(l)) push(n, 'heading carries an instruction or is over 80 characters');
        continue;
      }
      if (tableSep(l)) continue;
      if (l.includes('|') && tableSep(lines[i + 1] ?? '')) {
        if (INSTRUCTION.test(l)) push(n, 'table header carries an instruction');
        continue;
      }
      if (section === 'Docs to read' && LIST_ITEM.test(l)) {
        const m = DOC_ITEM.exec(l);
        if (!m || INSTRUCTION.test(m[2])) push(n, 'Docs to read item must be "- `path`: <when>" with no instruction');
        continue;
      }
      if (section === 'Local skills' && LIST_ITEM.test(l)) {
        if (!SKILL_ITEM.test(l)) push(n, `Local skills item must be "- \`name\`: use as <${ROLES.join('|')}>" or "- \`name\`: leave alone"`);
        continue;
      }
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
// read is listed in `skipped` with the reason, never silently dropped. `opts.hashOf(file)` -> { ok, sha256 } | { ok: false, reason },
// when given, supplies the hash instead (adopt finish: the committed blob's bytes, so the drift check can compare like with like);
// the adoptfs read still runs first, so its refusals still apply.
export function sourceHashes(root, docs, commit, opts = {}) {
  if (!Array.isArray(docs)) throw new TypeError('docs must be an array');
  if (commit !== null && (typeof commit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(commit))) throw new TypeError('commit must be a hex sha or null');
  const out = { commit: commit === null ? null : commit.toLowerCase(), docs: [], skipped: [] };
  for (const file of [...new Set(docs)]) {
    const r = readText(root, file);
    if (!r.ok) { out.skipped.push({ file: String(file), reason: r.reason }); continue; }
    const h = typeof opts.hashOf === 'function' ? opts.hashOf(file) : { ok: true, sha256: r.sha256 };
    if (h && h.ok && /^[0-9a-f]{64}$/.test(h.sha256)) out.docs.push({ file, sha256: h.sha256 });
    else out.skipped.push({ file: String(file), reason: String(h?.reason || 'cannot be hashed') });
  }
  return out;
}

// ---------------------------------------------------------------- redaction
// Repo text that adopt writes anywhere (rule text, imperatives, names) passes through here first. The same shapes the lint rejects are
// replaced by `[redacted]`: the four secret patterns, bearer tokens, `--password v`-style values, the value of a credential-looking key,
// high-entropy tokens, long hex runs and UUIDs. Fails closed: a line whose markup-stripped or NFKC copy still matches a secret pattern
// is replaced whole. Lines over MAX_CHARS * 4 are replaced whole too (no regex runs on them). Over-redaction is accepted.
const REDACTED = '[redacted]';
const CRED_KV = /(["']?)([A-Za-z_][A-Za-z0-9_.-]*)\1([ \t]*(?:=>|:=|=|:)[ \t]*)(["']?)([^\s"'`,;)\]}]+)/g;
const TOKEN = /[A-Za-z0-9+/_.-]{24,}/g;
// `scheme://user:password@`: the password part (the lint rejects any userinfo; here only the secret half is removed).
// The user may be empty (`redis://:pw@h`); the password runs to the LAST `@` of the whitespace-delimited token, so a raw `@`, `/`,
// `?` or `#` in a hand-written password (`P@ss/w0rd`) is covered. Fail closed: a query `@` after the host (`u:p@h/db?x=y@z`) and
// comma-joined URLs are redacted together. Quadratic in the worst case, so it only runs on capped lines: redactLine replaces lines
// over 1200 characters whole, and hasSecret uses URL_CRED_CAPPED.
// No `\b` before the scheme: `my_postgres://` and `2postgres://` are found too (the scheme match then starts at the first letter).
const URL_CRED = /([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\s:@/?#]{0,128}:)(\S*)@(?=[^\s@]*(?:\s|$))/g;
const URL_CRED_CAPPED = /([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\s:@/?#]{0,128}:)(\S{0,1200})@(?=[^\s@]{0,1200}(?:\s|$))/g;
// A 64-hex run right after `sha256:` is an image digest or our own hash: public, kept.
const isDigest = (h, off, all) => h.length === 64 && all.slice(Math.max(0, off - 7), off) === 'sha256:';
const globalOf = (re) => new RegExp(re.source, `${re.flags.replace('g', '')}g`);
function redactLine(l) {
  if (l.length > MAX_CHARS * 4) return '[line redacted: too long to check]';
  let s = l;
  if (/-----BEGIN [A-Z ]*PRIVATE KEY/.test(s)) return '[line redacted: private key]';
  for (const [, re] of SECRET_PATTERNS) s = s.replace(globalOf(re), REDACTED);
  s = s.replace(URL_CRED, (m, pre, pw) => (pw === REDACTED ? m : `${pre}${REDACTED}@`));
  s = s.replace(globalOf(BEARER), `Bearer ${REDACTED}`);
  for (const re of CRED_VALUE) s = s.replace(globalOf(re), REDACTED);
  s = s.replace(CRED_KV, (m, q, key, sep, q2, v) => (CRED_KEY.test(key) && !EXT.test(key) && !v.startsWith('[redacted') ? `${q}${key}${q}${sep}${q2}${REDACTED}` : m));
  s = s.replace(TOKEN, (t) => (highEntropy(t) ? REDACTED : t));
  // an image digest (`sha256:<64 hex>`) is public and kept; any other long hex run is redacted
  s = s.replace(HEX_RUN, (h, off, all) => (/\d/.test(h) && /[a-f]/i.test(h) && !isDigest(h, off, all) ? REDACTED : h));
  s = s.replace(globalOf(UUID), REDACTED);
  const stripped = s.replace(MARKUP, '');
  const nf = s.normalize('NFKC').replace(MARKUP, '');
  // Same split as the lint's contentChecks: the four patterns on every copy (the `_`-removed ones catch `g_h_p_...` splits); the
  // entropy rule only on copies that keep `_` (removing it joins snake_case names into one long single-case run).
  for (const v of [stripped, stripped.replace(/_/g, ''), nf, nf.replace(/_/g, '')]) {
    if (SECRET_PATTERNS.some(([, re]) => re.test(v))) return '[line redacted: possible secret]';
  }
  if (highEntropy(stripped) || highEntropy(nf)) return '[line redacted: possible secret]';
  return s;
}
export function redactSecrets(text) {
  return String(text).split('\n').map(redactLine).join('\n');
}
// The last check before a write: true when any line holds a secret shape the lint rejects: the four patterns or a private-key header,
// a bearer token, a `--password v`-style value, URL userinfo with a password, a high-entropy token, a long hex run (not an image digest
// and not our own `commit:`/`sha256:` hash lines) or a UUID. Credential-looking `key: value` pairs are not checked here: the report's
// own prose (`auth`, `session`) would trip it, and repo text has already been through redactSecrets.
export function hasSecret(text) {
  return String(text).split('\n').some((l) => {
    if (SECRET_PATTERNS.some(([, re]) => re.test(l)) || BEARER.test(l) || CRED_VALUE.some((re) => re.test(l))) return true;
    if ([...l.matchAll(URL_CRED_CAPPED)].some((m) => m[2] !== REDACTED)) return true;
    if (/^(?:commit: [0-9a-f]{7,64}| {4}sha256: [0-9a-f]{64})$/.test(l)) return false;
    if (highEntropy(l) || UUID.test(l)) return true;
    return [...l.matchAll(HEX_RUN)].some((m) => /\d/.test(m[0]) && /[a-f]/i.test(m[0]) && !isDigest(m[0], m.index, l));
  });
}
