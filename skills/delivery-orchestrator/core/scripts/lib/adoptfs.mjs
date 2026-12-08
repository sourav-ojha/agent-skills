// Safe repo reader for `project adopt`. Zero dependencies (node: builtins only).
// Reads a repository the user points at WITHOUT trusting it: credential-named files are never read, symlinks are never followed (the
// final component is opened O_NOFOLLOW and every parent directory is lstat'ed), only small regular text files are returned, and all
// output is confined to `<root>/.factory-adopt`.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { CRED_EXACT_NAMES } from './sandbox.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.factory-adopt']);
const OUT_DIR = '.factory-adopt';
const CRED_SUFFIXES = ['.bak', '.orig', '~', '.swp', '.old'];
const ENV_OK = new Set(['.env.example', '.env.sample']);
const CRED_SET = new Set(CRED_EXACT_NAMES);

function credSegment(seg) {
  const s = seg.toLowerCase();
  if (ENV_OK.has(s)) return false;
  if (s === '.env' || s.startsWith('.env.')) return true;
  for (const base of [s, ...CRED_SUFFIXES.filter((x) => s.endsWith(x)).map((x) => s.slice(0, -x.length))]) {
    if (CRED_SET.has(base) || base === '.envrc') return true;
    // key material and keystores; `prod.env`-style env files (`.env.example`/`.env.sample` are allowed above)
    if (/\.(pem|key|p12|pfx|p8|jks|keystore)$/.test(base) || /^id_rsa/.test(base) || /.\.env$/.test(base)) return true;
  }
  return false;
}

// True when ANY path segment names a credential or key-material file.
export function isCredentialName(rel) {
  return String(rel).split(/[\\/]+/).filter(Boolean).some(credSegment);
}

function gitFiles(root) {
  try { if (!fs.lstatSync(path.join(root, '.git'))) return null; } catch { return null; }
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'ls-files', '-z'],
    { cwd: root, encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 * 1024, env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } });
  if (r.error || r.status !== 0) return null;
  return r.stdout.split('\0').filter(Boolean);
}

function walk(root, maxDepth) {
  const out = [];
  const rec = (rel, depth) => {
    let ents;
    try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && depth < maxDepth) rec(r, depth + 1); } else if (e.isFile()) out.push(r);
    }
  };
  rec('', 1);
  return out;
}

// -> { files: string[] (relative, sorted), truncated }. Uses `git ls-files` for a git checkout, else a bounded walk.
export function listFiles(root, opts = {}) {
  const maxFiles = opts.maxFiles ?? 5000;
  const maxDepth = opts.maxDepth ?? 8;
  let cand = gitFiles(root);
  if (cand) {
    cand = cand.filter((f) => {
      const segs = f.split('/');
      if (segs.length > maxDepth || segs.slice(0, -1).some((s) => SKIP_DIRS.has(s)) || SKIP_DIRS.has(segs[0])) return false;
      try {
        let cur = root;
        for (const seg of segs.slice(0, -1)) { cur = path.join(cur, seg); if (!fs.lstatSync(cur).isDirectory()) return false; } // lstat: a symlinked parent is not a directory
        return fs.lstatSync(path.join(cur, segs.at(-1))).isFile();
      } catch { return false; }
    });
  } else cand = walk(root, maxDepth);
  cand.sort();
  const truncated = cand.length > maxFiles;
  return { files: truncated ? cand.slice(0, maxFiles) : cand, truncated };
}

// -> { ok: true, text, sha256 } | { ok: false, reason }. Never throws.
export function readText(root, rel, opts = {}) {
  const maxBytes = opts.maxBytes ?? 262144;
  if (typeof rel !== 'string' || !rel || path.isAbsolute(rel)) return { ok: false, reason: 'invalid path' };
  const segs = rel.split(/[\\/]+/).filter(Boolean);
  if (!segs.length || segs.includes('..') || segs.includes('.')) return { ok: false, reason: 'invalid path' };
  if (isCredentialName(rel)) return { ok: false, reason: 'credential file' };
  let fd;
  try {
    let cur = root;
    for (const s of segs.slice(0, -1)) {
      cur = path.join(cur, s);
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return { ok: false, reason: 'symlink in path' };
      if (!st.isDirectory()) return { ok: false, reason: 'not a directory' };
    }
    const file = path.join(cur, segs.at(-1));
    if (fs.lstatSync(file).isSymbolicLink()) return { ok: false, reason: 'symlink' };
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not a regular file' };
    if (st.size > maxBytes) return { ok: false, reason: `size ${st.size} over ${maxBytes} bytes` };
    const buf = Buffer.alloc(st.size);
    let n = 0;
    while (n < buf.length) { const k = fs.readSync(fd, buf, n, buf.length - n, n); if (!k) break; n += k; }
    const data = buf.subarray(0, n);
    if (data.includes(0)) return { ok: false, reason: 'binary file (NUL byte)' };
    return { ok: true, text: data.toString('utf8').replace(/\r\n/g, '\n'), sha256: crypto.createHash('sha256').update(data).digest('hex') };
  } catch (e) {
    return { ok: false, reason: `unreadable: ${e.code || e.message}` };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Resolves `out` against root; throws unless it is `<root>/.factory-adopt` or inside it with no symlinked component.
export function confineOut(root, out) {
  const abs = path.resolve(root, out);
  const base = path.resolve(root, OUT_DIR);
  if (abs !== base && !abs.startsWith(base + path.sep)) throw new Error(`output must be inside ${base}`);
  let cur = path.resolve(root);
  for (const s of path.relative(cur, abs).split(path.sep)) {
    cur = path.join(cur, s);
    let st;
    try { st = fs.lstatSync(cur); } catch (e) { if (e.code === 'ENOENT') break; throw e; }
    if (st.isSymbolicLink()) throw new Error(`${cur} is a symlink; refusing to write through it`);
    if (!st.isDirectory()) throw new Error(`${cur} is not a directory`);
  }
  return abs;
}

// Atomic write (temp file + rename) of `name` inside an existing outDir.
export function writeOut(outDir, name, text) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\\/\0]/.test(name)) throw new Error(`invalid output name: ${JSON.stringify(name)}`);
  const dst = path.join(outDir, name);
  try { if (fs.lstatSync(dst).isSymbolicLink()) throw new Error(`${dst} is a symlink; refusing to overwrite`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const tmp = path.join(outDir, `.${name}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o644 });
    fs.renameSync(tmp, dst);
  } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}
