// Repo map (Phase 4): a map of one commit of the repository for the builder, so it reads the layout instead of exploring the tree.
// Built only from a commit sha in the driver clone (`git ls-tree` / `git cat-file`, never a worktree). The tree is repo-written and
// untrusted, so the map holds paths, identifiers and integers only: names outside SAFE_PATH, symlinks and gitlinks are omitted,
// only IDENT export names are kept, no file text, comment or import specifier string is copied, and the map is cut to a byte cap.
// Cached per base commit and config hash under FACTORY_HOME/cache/repo-map/<repo-key>/ (outside the repository, write-denied to the
// builder). A cache file is trusted only when it is a regular file (opened without following links), within its size cap, in the
// exact form the driver writes and consistent with the commit's tree; anything else is removed and rebuilt. Safe to delete.
// SAFE_PATH allows a segment that starts with `-` (`-r.mjs`, `--test-only.mjs`): a consumer that passes map paths to a command must put
// `--` before them (or prefix them with `./`).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { builtinModules } from 'node:module';
import { isTestFile, testGlobs } from './antigaming.mjs';
import { writeJsonAtomic } from './factoryhome.mjs';
import { HEADINGS, CITE } from './adoptprofile.mjs';

export const REPO_MAP_VERSION = 5;
export const MAP_MAX_BYTES = 1048576;
export const MAX_PARSED = 2000;
export const SOURCE_MAX_BYTES = 262144;
export const SAFE_PATH = /^[A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+-]+)*$/;
export const IDENT = /^[A-Za-z_$][\w$]{0,63}$/;
const CACHE_READ_MAX = 2 * 1024 * 1024;
const MAX_RULES = 500;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const KEY = /^[A-Za-z0-9_.-]{1,200}$/;
const EXTS = ['.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts'];
const SOURCE = /\.(?:mjs|js|cjs|ts|tsx|jsx|mts|cts)$/;
// Files a test may import that carry no code of their own (an import edge to one ends there). Any other unparsed file is code the
// map cannot read (.vue, .svelte, ...): the importing file is dynamic and a test reaching it is in the always-run set.
const DATA = /\.(?:json|css|scss|sass|less|svg|png|jpe?g|gif|webp|ico|txt|md|html|wasm|node|csv|ya?ml|toml)$/i;
const BUILTINS = new Set(builtinModules);
const TESTISH = /(?:^|[._-])(?:test|spec)\./i;
const KEYS = ['version', 'base_sha', 'config_hash', 'files', 'exports', 'imports', 'dynamic', 'tests', 'testsFor', 'rules', 'omitted', 'truncated'];
const byStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const uniqSorted = (xs) => [...new Set(xs)].sort(byStr);
const safePath = (p) => p.length <= 200 && SAFE_PATH.test(p) && !p.split('/').some((s) => s === '.' || s === '..');

export const serialiseMap = (map) => `${JSON.stringify(map, null, 2)}\n`; // the exact bytes writeJsonAtomic writes

// ---- parsing (line-based) ------------------------------------------------------------------------------------------------------------
const REL = /^\.{1,2}\//;
const FROM = /\bfrom\s*(['"])([^'"\n]+)\1/g;
const SIDE = /^\s*import\s*(['"])([^'"\n]+)\1/;
const CALL = /(?<![\w$.])(?:import|require)\s*\(\s*([^)\n]*)/g;
const DECL = /^\s*export\s+(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\s*\*?|class|const\s+enum|const|let|var|interface|type|enum|namespace)\s*([A-Za-z_$\u0080-￿][\w$\u0080-￿]*)/;
const COMMENT = /^\s*(?:\/\/|\/\*|\*)/;

// Constructs that load or read repository files in ways this parser cannot follow: the file is flagged dynamic.
const OPAQUE = /\bcreateRequire\b|\bimport\.meta\.(?:glob|url|dirname|filename|resolve)\b|\b__(?:dirname|filename)\b|\brequire\.resolve\b/;
const LEAD = /^\s*(?:\/\*.*?\*\/|\*\/|\*.*?\*\/)/; // a leading block comment, or the end of one (` */ import ...`, ` * doc */ import ...`)

export function parseModule(text) {
  const imports = []; const bare = []; const exports = []; let braces = null;
  let dynamic = /\r(?!\n)|[\u2028\u2029]/.test(String(text)); // a lone CR, U+2028 or U+2029 is a line end this line-based parser does not split on
  const names = (body) => {
    for (const part of body.split(',')) {
      const m = /^\s*(?:type\s+)?([^\s]+)(?:\s+as\s+([^\s]+))?\s*$/.exec(part);
      if (m) exports.push(m[2] ?? m[1]);
    }
  };
  for (const rawLine of String(text).split('\n')) {
    let line = rawLine;
    while (LEAD.test(line)) line = line.replace(LEAD, ''); // `/* c */ import ...` is code
    if (braces !== null) {
      const end = line.indexOf('}');
      braces += ` ${end < 0 ? line : line.slice(0, end)}`;
      if (end >= 0) { names(braces); braces = null; }
    } else if (!COMMENT.test(line)) {
      const open = /^\s*export\s+(?:type\s+)?\{([^}]*)(\})?/.exec(line);
      if (open) { if (open[2]) names(open[1]); else braces = open[1]; }
      else if (/^\s*export\s+default\b/.test(line)) exports.push('default');
      else {
        const star = /^\s*export\s+\*\s+as\s+([^\s]+)/.exec(line);
        if (star) exports.push(star[1]);
        else { const d = DECL.exec(line); if (d) exports.push(d[1]); }
      }
    }
    if (COMMENT.test(line)) continue;
    if (OPAQUE.test(line) || /\bfrom\s*$/.test(line) || /\bfrom\s*\/\*/.test(line) || /^\s*import\s*$/.test(line)) dynamic = true; // a specifier on the next line, createRequire, import.meta reads
    for (const m of line.matchAll(FROM)) imports.push(m[2]);
    const side = SIDE.exec(line); if (side) imports.push(side[2]);
    for (const m of line.matchAll(CALL)) {
      const arg = m[1].trim();
      const lit = /^(['"])([^'"]*)\1$/.exec(arg) || /^`([^`$]*)`$/.exec(arg);
      if (lit) imports.push(lit[2] ?? lit[1]); else dynamic = true;
    }
  }
  for (let i = imports.length - 1; i >= 0; i--) if (!REL.test(imports[i])) bare.push(...imports.splice(i, 1));
  return { imports: [...new Set(imports)], bare: [...new Set(bare)], exports: [...new Set(exports.filter((n) => IDENT.test(n)))], dynamic };
}

const JS_TO_TS = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };
export function resolveSpecifier(from, spec, files) {
  if (!REL.test(String(spec))) return null;
  const p = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec)).replace(/\/+$/, '');
  if (!p || p === '.' || p === '..' || p.startsWith('../') || p.startsWith('/')) return null;
  const swap = JS_TO_TS[path.posix.extname(p)] ?? []; // `./util.js` written for util.ts (TypeScript NodeNext)
  for (const c of [p, ...swap.map((e) => p.slice(0, -path.posix.extname(p).length) + e), ...EXTS.map((e) => p + e), ...EXTS.map((e) => `${p}/index${e}`)]) if (files.has(c)) return c;
  return null;
}

// ---- affected tests ------------------------------------------------------------------------------------------------------------------
// testsFor: for every source some test reaches, the sorted tests whose transitive import closure (cycles and re-export barrels included, a test
// reaches itself) holds it; a test that reaches a dynamic-import file is listed under every source, since what it loads is unknown.
// null when the lists would be too large to ever fit the map (quadratic in the worst case): the caller then drops them.
const MAX_ENTRIES = Math.floor(MAP_MAX_BYTES / 8);
export function computeTestsFor(files, imports, dynamic, tests, sources) {
  const dyn = new Set(dynamic);
  const walk = (t) => { // the import closure of t, and whether it holds a dynamic file or unparsed code
    const seen = new Set([t]); const stack = [t]; let hasDyn = false;
    while (stack.length) {
      const f = stack.pop();
      if (dyn.has(f)) hasDyn = true;
      for (const g of Object.hasOwn(imports, f) ? imports[f] : []) {
        if (!sources.has(g) && !DATA.test(g)) hasDyn = true; // unparsed code (.vue, ...): what it imports is unknown
        if (!seen.has(g)) { seen.add(g); stack.push(g); }
      }
    }
    return { seen, hasDyn };
  };
  const named = tests.filter((t) => sources.has(t));
  // A file under tests/ that is not test-shaped by name and that no test-shaped test reaches is a setup root (--import, setupFiles,
  // globalSetup): it and everything it reaches affect every test through global state, so none of them gets an entry.
  const reached = new Set();
  for (const t of named) if (TESTISH.test(path.posix.basename(t))) for (const g of walk(t).seen) reached.add(g);
  const excluded = new Set();
  for (const t of named) if (!TESTISH.test(path.posix.basename(t)) && !reached.has(t)) for (const g of walk(t).seen) excluded.add(g);
  for (const t of named) if (excluded.has(t) && walk(t).hasDyn) return {}; // a setup root (or a test only it reaches) that can load anything: no narrowing
  const runnable = named.filter((t) => !excluded.has(t));
  const lists = new Map(); const always = [];
  let entries = 0;
  for (const t of runnable) {
    const { seen, hasDyn } = walk(t);
    if (hasDyn) { always.push(t); entries += sources.size; } else for (const f of seen) if (sources.has(f)) { (lists.get(f) ?? lists.set(f, []).get(f)).push(t); entries++; }
    if (entries > MAX_ENTRIES) return null;
  }
  const out = {};
  for (const f of files) if (sources.has(f) && !excluded.has(f)) { const l = uniqSorted([...(lists.get(f) ?? []), ...always]); if (l.length) out[f] = l; } // none reaches it: no entry
  return out;
}

// Which tests to run for a change (changed: {path, status: 'A'|'M'|'D'|'R'}[]). Fails closed: any uncertainty answers all:true with a
// short fixed reason. Only a modified source or test that has a testsFor entry narrows the selection. A test that can load files
// dynamically is already listed under every source, so it is selected without any extra rule.
export function affectedTests(map, changed) {
  const all = (why) => ({ all: true, tests: [], why });
  if (!map || typeof map !== 'object') return all('no repo map');
  if (map.truncated !== false) return all('the repo map is truncated');
  if (!map.testsFor || typeof map.testsFor !== 'object') return all('the repo map has no test lists');
  if (!Number.isSafeInteger(map.omitted) || map.omitted > 0) return all('some tree entries are not in the repo map');
  if (!Array.isArray(changed)) return all('the changed files are unknown');
  const picked = new Set();
  for (const c of changed) {
    if (!c || typeof c.path !== 'string' || typeof c.status !== 'string') return all('a changed file is malformed');
    if (c.status !== 'M') return all('a file was added, deleted, renamed or copied');
    if (!Object.hasOwn(map.testsFor, c.path) || !Array.isArray(map.testsFor[c.path])) return all('a changed file has no testsFor entry');
    const list = map.testsFor[c.path];
    if (!list.length) return all('a changed source is reached by no test');
    for (const t of list) picked.add(t);
  }
  return { all: false, tests: [...picked].sort(byStr), why: null };
}

// ---- building --------------------------------------------------------------------------------------------------------------------------
export function configHash(config) {
  const doc = { v: REPO_MAP_VERSION, test_globs: config?.verification?.test_globs ?? [], features_dir: config?.features_dir ?? null };
  return crypto.createHash('sha256').update(JSON.stringify(doc)).digest('hex').slice(0, 16);
}

const LS = /^(\d{6}) (\w+) ([0-9a-f]{40,64}) +(-|\d+)\t([\s\S]*)$/;
// The commit's tree reduced to safe blobs (sorted), the tests among them and the count of entries left out.
function listTree(git, sha, config) {
  if (!SHA.test(String(sha))) throw new Error('repo map: not a commit sha');
  const r = git('ls-tree', '-r', '-z', '--long', sha);
  if (r.code !== 0) throw new Error('repo map: git ls-tree failed');
  let omitted = 0; const entries = [];
  for (const rec of String(r.out).split('\0')) {
    if (!rec) continue;
    const m = LS.exec(rec);
    if (!m || m[2] !== 'blob' || (m[1] !== '100644' && m[1] !== '100755') || !safePath(m[5])) { omitted++; continue; }
    entries.push({ path: m[5], oid: m[3], size: Number(m[4]) });
  }
  entries.sort((a, b) => byStr(a.path, b.path));
  const files = entries.map((e) => e.path);
  const globs = testGlobs(config);
  return { entries, omitted, files, tests: files.filter((p) => isTestFile(p, globs)) };
}

function rulesOf(profile, fileSet) {
  if (typeof profile !== 'string') return [];
  const out = []; const seen = new Set(); let section = null;
  for (const line of profile.split('\n')) {
    const h = /^(#{1,6})\s+(.*?)\s*$/.exec(line);
    if (h) { section = h[1] === '##' && HEADINGS.includes(h[2]) ? h[2] : null; continue; }
    if (!section) continue;
    for (const m of line.matchAll(CITE)) {
      const file = m[1].replace(/\/{2,}/g, '/').replace(/^(?:\.\/)+/, '');
      const n = Number(m[2]);
      const k = `${section}\0${file}\0${n}`;
      if (!fileSet.has(file) || !Number.isSafeInteger(n) || n < 1 || seen.has(k)) continue;
      seen.add(k); out.push({ section, file, line: n });
      if (out.length >= MAX_RULES) return out;
    }
  }
  return out;
}

// Blob texts in batches: one `git show <oid>...` per batch prints the raw blobs back to back (gitsafe adds --no-textconv), split by
// the ls-tree sizes. The runner decodes UTF-8, so a split is used only when the decoded output re-encodes to exactly the expected
// size; a batch that does not (invalid UTF-8 in some blob) is halved until the odd blobs are read alone, and a batch whose read fails
// is read one blob at a time (`git cat-file blob`, the reference reading).
const BATCH_COUNT = 500;
const BATCH_BYTES = 32 * 1024 * 1024;
function readBlobs(git, list, texts = new Map()) {
  const single = (xs) => {
    for (const x of xs) {
      const b = git('cat-file', 'blob', x.oid);
      if (b.code !== 0) throw new Error('repo map: git cat-file failed');
      texts.set(x.oid, String(b.out));
    }
    return texts;
  };
  if (list.length === 1) return single(list);
  const r = git('show', ...list.map((x) => x.oid));
  if (r.code !== 0) return single(list);
  const buf = Buffer.from(String(r.out), 'utf8');
  if (buf.length !== list.reduce((n, x) => n + x.size, 0)) {
    const half = Math.ceil(list.length / 2);
    readBlobs(git, list.slice(0, half), texts);
    return readBlobs(git, list.slice(half), texts);
  }
  let off = 0;
  for (const x of list) { texts.set(x.oid, buf.subarray(off, off + x.size).toString('utf8')); off += x.size; }
  return texts;
}

// Declared dependencies per package.json directory, and the names of the in-repo packages (a bare specifier naming one is a workspace
// link to repo files whatever range declares it). More than MAX_PACKAGES package.json files: nothing counts as declared.
const MAX_PACKAGES = 200;
const DEP_RANGE = /^(?:workspace|file|link|portal|patch):/;
function packageIndex(git, listing) {
  const found = listing.entries.filter((x) => x.path === 'package.json' || x.path.endsWith('/package.json'));
  const byDir = new Map(); const names = new Set();
  if (found.length > MAX_PACKAGES) return { byDir, names, incomplete: true };
  for (const e of found) {
    if (!(e.size <= SOURCE_MAX_BYTES)) return { byDir, names, incomplete: true };
    const b = git('cat-file', 'blob', e.oid);
    let doc = null;
    if (b.code === 0) try { doc = JSON.parse(String(b.out)); } catch { /* unreadable: counts as incomplete below */ }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { byDir, names, incomplete: true };
    if (typeof doc.name === 'string') names.add(doc.name);
    const deps = new Set();
    for (const k of ['dependencies', 'devDependencies']) {
      const d = doc[k];
      if (d && typeof d === 'object' && !Array.isArray(d)) for (const [n, v] of Object.entries(d)) if (typeof v === 'string' && !DEP_RANGE.test(v)) deps.add(n);
    }
    byDir.set(path.posix.dirname(e.path) === '.' ? '' : path.posix.dirname(e.path), deps);
  }
  return { byDir, names, incomplete: false };
}
// A non-relative specifier is fine only as a builtin or a plain package name declared by a package.json on the importing file's path
// to the root (never an in-repo package name).
function declared(spec, from, idx) {
  if (spec.startsWith('node:') || BUILTINS.has(spec)) return true;
  const m = /^(@[a-z0-9][\w.~-]*\/[a-z0-9][\w.~-]*|[a-z0-9][\w.~-]*)(?:\/.*)?$/i.exec(spec);
  if (!m) return false;
  if (BUILTINS.has(m[1])) return true;
  if (idx.incomplete || idx.names.has(m[1])) return false;
  for (let d = path.posix.dirname(from); ; d = path.posix.dirname(d)) {
    const dir = d === '.' ? '' : d;
    if (idx.byDir.get(dir)?.has(m[1])) return true;
    if (dir === '') return false;
  }
}

function assemble(git, sha, config, profile, listing) {
  const fileSet = new Set(listing.files);
  let omitted = listing.omitted; let parsed = 0;
  const exports = {}; const imports = {}; const dynamic = [];
  const pkgs = packageIndex(git, listing);
  const wanted = listing.entries.filter((e) => SOURCE.test(e.path));
  let texts = new Map();
  for (let i = 0; i < wanted.length; i++) {
    const e = wanted[i];
    if (parsed >= MAX_PARSED || !(e.size <= SOURCE_MAX_BYTES)) { omitted++; continue; }
    if (!texts.has(e.oid)) {
      // the next batch: this source and the following readable ones (unique blobs, bounded by count and bytes)
      const batch = []; const seen = new Set(); let bytes = 0;
      for (let j = i; j < wanted.length && batch.length < BATCH_COUNT; j++) {
        const x = wanted[j];
        if (!(x.size <= SOURCE_MAX_BYTES) || seen.has(x.oid)) continue;
        if (batch.length && bytes + x.size > BATCH_BYTES) break;
        seen.add(x.oid); batch.push(x); bytes += x.size;
      }
      texts = readBlobs(git, batch);
    }
    const text = texts.get(e.oid);
    if (text.includes('\0')) { omitted++; continue; }
    parsed++;
    const p = parseModule(text);
    const ex = uniqSorted(p.exports);
    if (ex.length) exports[e.path] = ex;
    // every dependency the map cannot resolve to a file (or a declared package) makes the importing file dynamic
    let flag = p.dynamic; const edges = [];
    for (const spec of p.imports) {
      const r = /[?#]/.test(spec) ? null : resolveSpecifier(e.path, spec, fileSet);
      if (!r) { flag = true; continue; }
      if (r === e.path) continue;
      if (!SOURCE.test(r) && !DATA.test(r)) flag = true;
      edges.push(r);
    }
    for (const spec of p.bare) if (!declared(spec, e.path, pkgs)) flag = true;
    const im = uniqSorted(edges);
    if (im.length) imports[e.path] = im;
    if (flag) dynamic.push(e.path);
  }
  const dyn = uniqSorted(dynamic);
  // testsFor only for a fully parsed tree (some entry left out answers all anyway); null when it would be too large
  const testsFor = omitted === 0 ? computeTestsFor(listing.files, imports, dyn, listing.tests, new Set(listing.files.filter((f) => SOURCE.test(f)))) : {};
  const map = { version: REPO_MAP_VERSION, base_sha: sha, config_hash: configHash(config), files: listing.files, exports, imports, dynamic,
    tests: listing.tests, testsFor: testsFor ?? {}, rules: rulesOf(profile, fileSet), omitted, truncated: testsFor === null };
  return fit(map);
}

// Over the byte cap: drop testsFor, then exports, then imports, then keep the longest prefix of files that fits (tests, dynamic and rules follow).
const size = (m) => Buffer.byteLength(serialiseMap(m));
function fit(map) {
  if (size(map) <= MAP_MAX_BYTES) return map;
  let m = { ...map, testsFor: {}, truncated: true };
  if (size(m) <= MAP_MAX_BYTES) return m;
  m = { ...m, exports: {} };
  if (size(m) <= MAP_MAX_BYTES) return m;
  m = { ...m, imports: {} };
  if (size(m) <= MAP_MAX_BYTES) return m;
  const cut = (n) => {
    const kept = new Set(map.files.slice(0, n));
    return { ...m, files: map.files.slice(0, n), dynamic: map.dynamic.filter((f) => kept.has(f)), tests: map.tests.filter((f) => kept.has(f)), rules: map.rules.filter((r) => kept.has(r.file)) };
  };
  let lo = 0; let hi = map.files.length;
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (size(cut(mid)) <= MAP_MAX_BYTES) lo = mid; else hi = mid - 1; }
  return cut(lo);
}

export function buildRepoMap({ git, sha, config, profile }) {
  return assemble(git, sha, config, profile, listTree(git, sha, config));
}

// ---- cache ----------------------------------------------------------------------------------------------------------------------------
// The default directory check (factory.mjs passes its privateDir): created 0700, never a symlink, a directory owned by this user.
function ownedDir(dir) {
  try { fs.lstatSync(dir); } catch { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== process.getuid()) throw new Error('repo map: a cache directory is a symlink, not a directory, or owned by another user');
  return dir;
}

// The cache file's text: a regular file opened without following links and without blocking (a FIFO is then rejected by isFile), at most CACHE_READ_MAX bytes. null otherwise.
function readCache(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); } catch { return null; }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > CACHE_READ_MAX) return null;
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) { const n = fs.readSync(fd, buf, off, st.size - off, off); if (n <= 0) break; off += n; }
    return buf.subarray(0, off).toString('utf8');
  } catch { return null; } finally { fs.closeSync(fd); }
}

const strArr = (a) => Array.isArray(a) && a.every((x) => typeof x === 'string');
const sortedUniq = (a) => a.every((x, i) => i === 0 || byStr(a[i - 1], x) < 0);
// A cached map is used only in the exact form the driver writes and consistent with the tree it was built from.
function trusted(doc, raw, sha, config, listing) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || Object.keys(doc).join() !== KEYS.join()) return false;
  if (raw !== serialiseMap(doc) || Buffer.byteLength(raw) > MAP_MAX_BYTES) return false;
  if (doc.version !== REPO_MAP_VERSION || doc.base_sha !== sha || doc.config_hash !== configHash(config) || typeof doc.truncated !== 'boolean') return false;
  if (!Number.isSafeInteger(doc.omitted) || doc.omitted < listing.omitted) return false;
  const { files } = doc;
  if (!strArr(files) || files.length > listing.files.length || (!doc.truncated && files.length !== listing.files.length)) return false;
  if (files.some((f, i) => f !== listing.files[i])) return false;
  const kept = new Set(files);
  if (!strArr(doc.tests) || doc.tests.join('\0') !== listing.tests.filter((f) => kept.has(f)).join('\0')) return false;
  if (!strArr(doc.dynamic) || !sortedUniq(doc.dynamic) || !doc.dynamic.every((f) => kept.has(f) && SOURCE.test(f))) return false;
  for (const k of ['exports', 'imports']) if (!doc[k] || typeof doc[k] !== 'object' || Array.isArray(doc[k])) return false;
  for (const [f, v] of Object.entries(doc.exports)) if (!kept.has(f) || !SOURCE.test(f) || !strArr(v) || !v.length || !sortedUniq(v) || !v.every((n) => IDENT.test(n))) return false;
  for (const [f, v] of Object.entries(doc.imports)) if (!kept.has(f) || !SOURCE.test(f) || !strArr(v) || !v.length || !sortedUniq(v) || !v.every((x) => kept.has(x))) return false;
  if (!doc.testsFor || typeof doc.testsFor !== 'object' || Array.isArray(doc.testsFor)) return false;
  // testsFor is derived: empty when truncated or when an entry was left out of the parse; otherwise recomputed from the cached edges
  const expected = doc.truncated || doc.omitted > 0 ? {} : computeTestsFor(files, doc.imports, doc.dynamic, doc.tests, new Set(files.filter((f) => SOURCE.test(f))));
  if (expected === null || JSON.stringify(expected) !== JSON.stringify(doc.testsFor)) return false;
  if (!Array.isArray(doc.rules) || doc.rules.length > MAX_RULES) return false;
  for (const r of doc.rules) if (!r || typeof r !== 'object' || Object.keys(r).join() !== 'section,file,line' || !HEADINGS.includes(r.section) || !kept.has(r.file) || !Number.isSafeInteger(r.line) || r.line < 1) return false;
  return true;
}

export function loadOrBuildRepoMap({ fh, key, git, sha, config, profile, dir = ownedDir }) {
  if (!KEY.test(String(key)) || key === '.' || key === '..') throw new Error('repo map: invalid repository key');
  const listing = listTree(git, sha, config);
  const d = dir(path.join(dir(path.join(dir(path.join(fh, 'cache')), 'repo-map')), key));
  const file = path.join(d, `${sha}-${configHash(config)}.json`);
  const raw = readCache(file);
  if (raw !== null) {
    let doc = null; try { doc = JSON.parse(raw); } catch { /* rebuilt below */ }
    if (trusted(doc, raw, sha, config, listing)) return { map: doc, cached: true };
  }
  fs.rmSync(file, { force: true, recursive: true }); // a symlink is removed itself, never its target
  const map = assemble(git, sha, config, profile, listing);
  writeJsonAtomic(file, map);
  return { map, cached: false };
}
