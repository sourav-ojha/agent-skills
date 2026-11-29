// Checkpoints of a ui verification (U31): FACTORY_HOME/checkpoints/<owner>__<repo>/<FEATURE-ID>.<sha>.json. After each finished ui run
// the verifier records its result, so an interruption (a usage limit, a stop, a budget hold) or a driver crash does not throw the
// finished runs away. A checkpoint is reused only when the sha and all three hashes match: scenarios_hash, criteria_hash and
// evaluator_hash (the evaluator prompt and the effective model, so a switch to the fallback model restarts every run). It is deleted
// when a verdict is written. Reading is fail-closed like verdict.mjs: anything missing, oversized, symlinked, not a regular file, not
// JSON, of the wrong shape or for another feature or sha reads as null and never throws. A checkpoint never decides a verdict by
// itself: it only stands in for a run the verifier would otherwise repeat.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { factoryHome, writeJsonAtomic } from './factoryhome.mjs';
import { checkRepoKey, SCEN_ID } from './scenarios.mjs';
import { FEATURE_ID } from './queue.mjs';
import { UI_FAMILIES } from './evaluator.mjs';

const SHA = /^[0-9a-f]{40}$/;
const HASH = /^sha256:[0-9a-f]{64}$/;
const MAX_BYTES = 1024 * 1024;
const MAX_RUNS = 1000;
const DOC_KEYS = ['sha', 'scenarios_hash', 'criteria_hash', 'evaluator_hash', 'runs'];
const STATUSES = ['pass', 'fail', 'blocked'];

const plain = (o) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.getPrototypeOf(o) === Object.prototype;
const onlyKeys = (o, allowed, required) => Object.keys(o).every((k) => allowed.includes(k)) && required.every((k) => Object.hasOwn(o, k));

function validRun(r) {
  return plain(r) && onlyKeys(r, ['id', 'run', 'status', 'family', 'steered'], ['id', 'run', 'status'])
    && typeof r.id === 'string' && SCEN_ID.test(r.id)
    && Number.isInteger(r.run) && r.run >= 1 && r.run <= 2
    && STATUSES.includes(r.status)
    && (r.family === undefined || UI_FAMILIES.includes(r.family))
    && (r.steered === undefined || r.steered === true);
}

// Shared by the writer and the reader, so the writer can never produce a file the reader rejects.
export function validCheckpoint(doc) {
  return plain(doc) && Object.keys(doc).length === DOC_KEYS.length && DOC_KEYS.every((k) => Object.hasOwn(doc, k))
    && typeof doc.sha === 'string' && SHA.test(doc.sha)
    && [doc.scenarios_hash, doc.criteria_hash, doc.evaluator_hash].every((h) => typeof h === 'string' && HASH.test(h))
    && Array.isArray(doc.runs) && doc.runs.length <= MAX_RUNS && doc.runs.every(validRun);
}

// The hash of what a ui run depends on besides the commit and the scenarios: the evaluator prompt text and the model that runs it
// (the fallback-model override if active, else the configured model, else the literal "default").
export function evaluatorHash({ promptText, effectiveModel }) {
  if (typeof promptText !== 'string') throw new TypeError('promptText must be a string');
  const model = typeof effectiveModel === 'string' && effectiveModel ? effectiveModel : 'default';
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify({ prompt: promptText, model })).digest('hex')}`;
}

export function checkpointPath(repoKey, id, sha) {
  checkRepoKey(repoKey);
  if (typeof id !== 'string' || id.length > 64 || !FEATURE_ID.test(id)) throw new Error('invalid feature id (expected FEATURE-<n>)');
  if (typeof sha !== 'string' || !SHA.test(sha)) throw new Error('invalid sha (expected 40 lowercase hex characters)');
  return path.join(factoryHome(), 'checkpoints', repoKey, `${id}.${sha}.json`);
}

const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };

// { runs } when the file is valid for this feature and sha and every hash in `want` matches; otherwise null. Never throws.
export function readCheckpoint(repoKey, id, sha, want) {
  let fd;
  try {
    const file = checkpointPath(repoKey, id, sha);
    for (const d of [path.join(factoryHome(), 'checkpoints'), path.dirname(file)]) { const st = fs.lstatSync(d); if (st.isSymbolicLink() || !st.isDirectory()) return null; }
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    const buf = Buffer.alloc(MAX_BYTES + 1);
    let n = 0;
    for (;;) { const r = fs.readSync(fd, buf, n, buf.length - n, null); if (r === 0) break; n += r; if (n > MAX_BYTES) return null; }
    const doc = JSON.parse(buf.subarray(0, n).toString('utf8'));
    if (!validCheckpoint(doc) || doc.sha !== sha) return null;
    if (!want || doc.scenarios_hash !== want.scenarios_hash || doc.criteria_hash !== want.criteria_hash || doc.evaluator_hash !== want.evaluator_hash) return null;
    return { runs: doc.runs };
  } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ } }
}

// Throws on an invalid doc or a symlinked checkpoints directory. The write is atomic (temp file, then rename).
export function writeCheckpoint(repoKey, id, doc) {
  if (!validCheckpoint(doc)) throw new Error('invalid checkpoint document');
  const file = checkpointPath(repoKey, id, doc.sha);
  const root = path.join(factoryHome(), 'checkpoints');
  for (const d of [root, path.dirname(file)]) {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    if (isLink(d) || !fs.lstatSync(d).isDirectory()) throw new Error('refusing to write: checkpoints directory is a symlink');
  }
  writeJsonAtomic(file, doc);
  return file;
}

// A missing file is not an error. A symlink at the path is removed as a link, never followed.
export function removeCheckpoint(repoKey, id, sha) {
  try { fs.rmSync(checkpointPath(repoKey, id, sha), { force: true }); } catch { /* absent, or an unusable path */ }
}
