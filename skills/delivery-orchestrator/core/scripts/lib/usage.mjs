// Daily token usage store: <home>/usage/<local YYYY-MM-DD>/<repo-key>.json. Zero dependencies.
// "Tokens" = in + out + cache_create; cache reads are recorded but never counted.
// Fail closed: an unreadable or malformed usage file throws UsageError, it is never read as zero.
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './factoryhome.mjs';
import { FEATURE_ID } from './queue.mjs';

export class UsageError extends Error {
  constructor(message) { super(message); this.name = 'UsageError'; }
}

const pad = (n) => String(n).padStart(2, '0');
export const localDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const num = (x) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);
export const tokensOf = (e) => num(e?.in) + num(e?.out) + num(e?.cache_create);

// featureUsage(f, { turnsExclude, tokensExclude, tokenRoles }): `turnsExclude` drops those roles' turns (the turn cap is a builder
// runaway guard, U48: evaluator turns are bounded by max_turns x sessions instead); `tokensExclude` drops those roles' tokens and
// `tokenRoles`, when given, counts only those roles' tokens (evaluator tokens go to the verification cap, not the builder's). The
// builder cap uses the exclude form, so a session of no known role still counts (fail closed). No options: every session.
export function featureUsage(f, { turnsExclude = [], tokensExclude = [], tokenRoles = null } = {}) {
  let tokens = 0; let turns = 0;
  for (const s of Array.isArray(f?.sessions) ? f.sessions : []) {
    if ((!tokenRoles || tokenRoles.includes(s?.role)) && !tokensExclude.includes(s?.role)) tokens += tokensOf(s);
    if (!turnsExclude.includes(s?.role)) turns += num(s?.turns);
  }
  return { tokens, turns };
}
// The verification usage of a feature against budgets.feature.verify_tokens (U48, U49): evaluator tokens plus the feature's author
// tokens. There is no queue feature at authoring time, so f.sessions never holds author sessions: they come from the per-feature
// author-usage records (readAuthorUsage) and are passed in. cache_read stays out on both sides.
export function verifyUsage(f, author = null) {
  let tokens = 0;
  for (const s of Array.isArray(f?.sessions) ? f.sessions : []) if (s?.role === 'evaluator') tokens += tokensOf(s);
  return tokens + tokensOf(author);
}

// Same convention as privateDir in factory.mjs: 0700, a real directory, owned by this user.
function privateDir(dir) {
  try { fs.lstatSync(dir); } catch { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== process.getuid()) throw new UsageError(`usage directory ${dir} is a symlink, not a directory, or owned by another user`);
  return dir;
}

const COUNTERS = ['tokens', 'cache_read', 'turns'];

function readFileStrict(file) {
  let o;
  try { o = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new UsageError(`usage file ${file} is unreadable or corrupt: ${e.message}`); }
  if (!o || typeof o !== 'object' || Array.isArray(o) || COUNTERS.some((k) => !(Number.isFinite(o[k]) && o[k] >= 0))) throw new UsageError(`usage file ${file} is malformed`);
  return o;
}

export function addUsage(home, repoKey, date, entry) {
  if (!/^[A-Za-z0-9._-]+$/.test(String(repoKey)) || repoKey === '.' || repoKey === '..') throw new UsageError(`invalid repo key ${repoKey}`);
  const dir = privateDir(path.join(privateDir(path.join(home, 'usage')), localDay(date)));
  const file = path.join(dir, `${repoKey}.json`);
  const cur = fs.existsSync(file) ? readFileStrict(file) : { tokens: 0, cache_read: 0, turns: 0 };
  writeJsonAtomic(file, { tokens: cur.tokens + tokensOf(entry), cache_read: cur.cache_read + num(entry?.cache_read), turns: cur.turns + num(entry?.turns) });
}

export function dayUsage(home, date) {
  const root = path.join(home, 'usage');
  const dir = path.join(root, localDay(date));
  if (!fs.existsSync(root) && !fs.existsSync(dir)) return { tokens: 0, turns: 0 };
  privateDir(root);
  if (!fs.existsSync(dir)) return { tokens: 0, turns: 0 };
  privateDir(dir);
  let tokens = 0; let turns = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue; // in-flight atomic-write temp files are named <file>.json.tmp-<pid>
    const o = readFileStrict(path.join(dir, name));
    tokens += o.tokens; turns += o.turns;
  }
  return { tokens, turns };
}

// ---- author-usage records (U49) ------------------------------------------------------------------------------------------------------
// FACTORY_HOME/records/<repo-key>/author-usage.jsonl: one JSON line per author session, appended when the session ends. The driver holds
// the repository lock when it appends. The reader sums one feature's complete lines and skips anything else (a partial last line from a
// crash, an unparsable or wrong-shaped line, a missing, symlinked or oversized file), so damage can only lower the count, never throw.
const SESSION_ID = /^[A-Za-z0-9-]{1,128}$/;
const AUTHOR_COUNTERS = ['in', 'out', 'cache_create', 'cache_read', 'turns'];
const AUTHOR_MAX_BYTES = 8 * 1024 * 1024;
const authorFile = (fh, repoKey) => {
  if (!/^[A-Za-z0-9._-]+$/.test(String(repoKey)) || repoKey === '.' || repoKey === '..') throw new UsageError(`invalid repo key ${repoKey}`);
  return path.join(fh, 'records', repoKey, 'author-usage.jsonl');
};
const validAuthorRec = (r) => r !== null && typeof r === 'object' && !Array.isArray(r)
  && typeof r.at === 'string' && typeof r.feature === 'string' && FEATURE_ID.test(r.feature)
  && AUTHOR_COUNTERS.every((k) => Number.isSafeInteger(r[k]) && r[k] >= 0);

export function appendAuthorUsage(fh, repoKey, rec) {
  const file = authorFile(fh, repoKey);
  const r = { at: rec?.at, feature: rec?.feature, ...(typeof rec?.id === 'string' && SESSION_ID.test(rec.id) ? { id: rec.id } : {}), ...Object.fromEntries(AUTHOR_COUNTERS.map((k) => [k, rec?.[k]])) };
  if (!validAuthorRec(r)) throw new UsageError('invalid author usage record');
  privateDir(path.dirname(file));
  const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const size = fs.fstatSync(fd).size;
    let lead = '';
    if (size > 0) { const b = Buffer.alloc(1); fs.readSync(fd, b, 0, 1, size - 1); if (b[0] !== 0x0a) lead = '\n'; }
    fs.writeSync(fd, `${lead}${JSON.stringify(r)}\n`);
  } finally { fs.closeSync(fd); }
}

// The valid author-usage lines of one feature, in file order (an absent or unusable file gives none).
function authorLines(fh, repoKey, feature) {
  const out = [];
  let fd;
  try {
    const file = authorFile(fh, repoKey);
    for (const d of [path.join(fh, 'records'), path.dirname(file)]) { const st = fs.lstatSync(d); if (st.isSymbolicLink() || !st.isDirectory()) return out; }
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > AUTHOR_MAX_BYTES) return out;
    const text = Buffer.alloc(st.size);
    let n = 0;
    while (n < st.size) { const r = fs.readSync(fd, text, n, st.size - n, null); if (r === 0) break; n += r; }
    for (const line of text.subarray(0, n).toString('utf8').split('\n')) {
      let r; try { r = JSON.parse(line); } catch { continue; }
      if (validAuthorRec(r) && r.feature === feature) out.push(r);
    }
  } catch { /* absent or unusable: counts what was read so far */ } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ } }
  return out;
}

export function readAuthorUsage(fh, repoKey, feature) {
  const sum = { in: 0, out: 0, cache_create: 0, cache_read: 0, turns: 0 };
  for (const r of authorLines(fh, repoKey, feature)) for (const k of AUTHOR_COUNTERS) sum[k] += r[k];
  return sum;
}

// The author sessions that carry a session id (older lines have none): {id, at, tokens} for `si` to match against transcripts. `at`
// (the line's ISO time, kept only when it parses) lets si charge each session to exactly one run record; a line without one is
// returned without `at` and si reports it as unattributed.
export function readAuthorSessions(fh, repoKey, feature) {
  return authorLines(fh, repoKey, feature).filter((r) => typeof r.id === 'string' && SESSION_ID.test(r.id))
    .map((r) => ({ id: r.id, ...(r.at.length <= 40 && Number.isFinite(Date.parse(r.at)) ? { at: r.at } : {}), tokens: tokensOf(r) }));
}
