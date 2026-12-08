// Hidden-scenario files: schema lint, canary, hash, approval, storage. Zero dependencies.
// Lint output reaches the driver's terminal (and possibly builder-visible logs): problems carry IDs and counts ONLY,
// never scenario text, data, paths or the canary. Free-form values are never echoed; unsafe IDs are reported by index.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { factoryHome, writeJsonAtomic, readJson } from './factoryhome.mjs';
import { FEATURE_ID } from './queue.mjs';
import { matchCliContract, matchUiStart, validUiPath } from './criteria.mjs';
import { UI_LIMITS, UI_VIEWPORTS } from './evaluator.mjs';
import { jsonPathParses } from './apicheck.mjs';

export const CRIT_ID = /^(AC|EC|ER)-[1-9]\d{0,3}$/;
export const SCEN_ID = /^S-\d{1,4}$/;
const CANARY = /^fx-[0-9a-f]{6}$/;
const KINDS = ['api', 'ui', 'cli'];

export const newCanary = () => `fx-${randomBytes(3).toString('hex')}`;

const MAX_DEPTH = 50;
const BY = /^[\w.@-]{1,64}$/;
// Accepted assertion shapes: ONE place. Task 8's verification engine must execute exactly this list.
//   { status: <integer 100-599> }
//   { header: <name>, equals: <string> } or { header: <name>, matches: <non-empty regex string> }
//   { json_path: <path>, <exactly one of equals|contains|not_contains|count|matches>: <value> }
// An empty-string `contains` or `matches` is vacuous (always true on strings) and is refused. Every api scenario must also
// carry at least one `status` assertion (lintScenarios), so an error response cannot pass on body assertions alone.
export const JSON_PATH_OPS = ['equals', 'contains', 'not_contains', 'count', 'matches'];
export const validAssertion = (a) => {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
  const keys = Object.keys(a);
  if ('status' in a) return keys.length === 1 && Number.isInteger(a.status) && a.status >= 100 && a.status <= 599;
  if ('header' in a) {
    const ops = keys.filter((k) => k !== 'header');
    return typeof a.header === 'string' && a.header !== '' && ops.length === 1 && (ops[0] === 'equals' || ops[0] === 'matches') && typeof a[ops[0]] === 'string'
      && !(ops[0] === 'matches' && a.matches === '');
  }
  if ('json_path' in a) {
    const ops = keys.filter((k) => k !== 'json_path');
    return typeof a.json_path === 'string' && a.json_path !== '' && ops.length === 1 && JSON_PATH_OPS.includes(ops[0])
      && !(ops[0] === 'contains' && a.contains === '')
      && !(ops[0] === 'matches' && (typeof a.matches !== 'string' || a.matches === ''));
  }
  return false;
};
// ---- cli scenarios ----------------------------------------------------------------------------------------------------------------
// Limits from the cli design ("Scenario shape"). Tasks 4 and 5 (runner, verifier) import them so lint and run agree.
export const CLI_LIMITS = Object.freeze({ maxArgs: 64, maxArgLen: 4096, maxStdinBytes: 64 * 1024, maxSetupFiles: 50, maxFileTextBytes: 256 * 1024, maxSetupRuns: 10, maxAssertions: 100, maxPathLen: 256, maxRegexLen: 256 });
// Relative, forward slashes, no `..` segment, no leading `/`, no NUL, at most 256 characters.
export const validRelPath = (p) => typeof p === 'string' && p !== '' && p.length <= CLI_LIMITS.maxPathLen
  && !p.startsWith('/') && !p.includes('\\') && !p.includes('\0') && !p.split('/').some((x) => x === '..' || x === '');
const foldPath = (p) => path.posix.normalize(p).normalize('NFC').toLowerCase();
const TEXT_OPS = ['equals', 'contains', 'not_contains', 'matches'];
const regexOk = (re) => typeof re === 'string' && re !== '' && re.length <= CLI_LIMITS.maxRegexLen && (() => { try { new RegExp(re); return true; } catch { return false; } })();
// A text check: exactly one text op on the whole text, or `json_path` plus exactly one JSON_PATH_OPS entry.
const validTextCheck = (t) => {
  if (!t || typeof t !== 'object' || Array.isArray(t)) return false;
  const keys = Object.keys(t);
  // Refuses exactly what the runner's prepareTextCheck refuses: a path its engine cannot parse ($.. , $["a"], no leading $) and a count
  // that is not a non-negative integer, so a stored set cannot break late (verifyFeature throwing) on a shape that linted clean.
  if ('json_path' in t) {
    return validAssertion(t) && jsonPathParses(t.json_path) && (!('matches' in t) || regexOk(t.matches))
      && (!('count' in t) || (Number.isInteger(t.count) && t.count >= 0));
  }
  if (keys.length !== 1 || !TEXT_OPS.includes(keys[0])) return false;
  const [op] = keys;
  if (typeof t[op] !== 'string') return false;
  if (op === 'contains') return t.contains !== '';
  if (op === 'matches') return regexOk(t.matches);
  return true;
};
// Accepted cli assertion shapes (Task 5's engine must execute exactly this list):
//   { exit: <integer 0-255> }
//   { stdout | stderr: <text check> }
//   { file: <relative path>, exists: <boolean> }
//   { file: <relative path>, <text check> }
export const validCliAssertion = (a) => {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
  const keys = Object.keys(a);
  if ('exit' in a) return keys.length === 1 && Number.isInteger(a.exit) && a.exit >= 0 && a.exit <= 255;
  if ('stdout' in a || 'stderr' in a) return keys.length === 1 && validTextCheck(a.stdout ?? a.stderr);
  if ('file' in a) {
    if (!validRelPath(a.file)) return false;
    const { file: _f, ...rest } = a;
    if ('exists' in rest) return Object.keys(rest).length === 1 && typeof rest.exists === 'boolean';
    return validTextCheck(rest);
  }
  return false;
};
// One invocation (`run` or a `setup.runs` entry): shared with the runner (clicheck.mjs) so lint and run accept the same shapes.
export const validArgs = (args) => Array.isArray(args) && args.length <= CLI_LIMITS.maxArgs
  && args.every((x) => typeof x === 'string' && x.length <= CLI_LIMITS.maxArgLen && !x.includes('\0'));
export const validStdin = (v) => v === undefined || (typeof v === 'string' && Buffer.byteLength(v) <= CLI_LIMITS.maxStdinBytes);
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (o, allowed) => Object.keys(o).every((k) => allowed.includes(k));
export const validCliInvocation = (r) => Boolean(isObj(r) && onlyKeys(r, ['args', 'stdin']) && validArgs(r.args) && validStdin(r.stdin));
function lintCli(s, label, criteria, problems) {
  const contract = criteria.cliContract;
  const bad = (m) => problems.push(`scenario ${label}: ${m}`);
  const runOk = (r, what) => {
    if (!validCliInvocation(r)) { bad(`${what} needs args (max ${CLI_LIMITS.maxArgs} strings of ${CLI_LIMITS.maxArgLen} chars, no NUL) and optional stdin (max 64 KiB)`); return; }
    if (!Array.isArray(contract) || contract.length === 0) bad(`${what} cannot match: the spec has no CLI contract`);
    else if (!matchCliContract(contract, r.args)) bad(`${what} args are not a command in the CLI contract`);
  };
  if (s.run === undefined) bad('cli scenario needs run');
  else runOk(s.run, 'run');
  if (!nonEmptyArr(s.assert)) bad('cli scenario needs a non-empty assert');
  else if (s.assert.length > CLI_LIMITS.maxAssertions) bad(`cli scenario has ${s.assert.length} assertions (max ${CLI_LIMITS.maxAssertions})`);
  else {
    const n = s.assert.filter((a) => !validCliAssertion(a)).length;
    if (n) bad(`${n} assertion(s) are not a recognised shape`);
    if (!s.assert.some((a) => validCliAssertion(a) && 'exit' in a)) bad('cli scenario needs an exit assertion');
  }
  if (s.setup === undefined) return;
  if (!isObj(s.setup) || !onlyKeys(s.setup, ['files', 'runs'])) { bad('cli setup must be an object with files and runs'); return; }
  const { files, runs } = s.setup;
  if (files !== undefined) {
    if (!Array.isArray(files)) bad('setup.files must be an array');
    else if (files.length > CLI_LIMITS.maxSetupFiles) bad(`setup has ${files.length} files (max ${CLI_LIMITS.maxSetupFiles})`);
    else {
      // Compared the way the runner compares them: normalised, NFC and case-folded (macOS is case-insensitive).
      const paths = files.map((f) => (isObj(f) && validRelPath(f.path) ? foldPath(f.path) : null)).filter((x) => x !== null);
      const set = new Set(paths);
      if (set.size !== paths.length) bad('setup.files has a duplicate path');
      else if (paths.some((p) => [...set].some((q) => q.startsWith(`${p}/`)))) bad('setup.files has a file that is also a directory of another');
      else if (Array.isArray(s.assert) && s.assert.some((a) => isObj(a) && a.exists === true && validRelPath(a.file) && set.has(foldPath(a.file)))) {
        bad('an assertion checks that a setup file exists (the program did not create it); assert on a file the program writes');
      }
    }
    if (Array.isArray(files) && files.length <= CLI_LIMITS.maxSetupFiles) files.forEach((f, k) => {
      if (!isObj(f) || !onlyKeys(f, ['path', 'text']) || !validRelPath(f.path) || typeof f.text !== 'string' || Buffer.byteLength(f.text) > CLI_LIMITS.maxFileTextBytes) bad(`setup file ${k + 1} needs a relative path and text (max 256 KiB)`);
    });
  }
  if (runs !== undefined) {
    if (!Array.isArray(runs)) bad('setup.runs must be an array');
    else if (runs.length > CLI_LIMITS.maxSetupRuns) bad(`setup has ${runs.length} runs (max ${CLI_LIMITS.maxSetupRuns})`);
    else runs.forEach((r, k) => runOk(r, `setup run ${k + 1}`));
  }
}
// ---- ui scenarios -----------------------------------------------------------------------------------------------------------------
// Limits come from evaluator.mjs (UI_LIMITS, UI_VIEWPORTS). Problems carry counts only, never scenario text.
const UI_KEYS = ['id', 'covers', 'kind', 'start', 'viewport', 'setup', 'steps', 'expect'];
const UI_SCHEME = /[a-z][a-z0-9+.-]*:\/\/|\b(?:javascript|data|file|vbscript):/i;
const uiText = (t) => typeof t === 'string' && t.trim() !== '' && t.length <= UI_LIMITS.entryChars;
// An expect entry: a string (presence) or exactly { absent: <string> } (absence). Returns its text, or null when malformed.
const expectText = (e) => (typeof e === 'string' ? (uiText(e) ? e : null) : (isObj(e) && onlyKeys(e, ['absent']) && 'absent' in e && uiText(e.absent) ? e.absent : null));
// Contract-free shape problems of a ui scenario (U1, U2, U7, U9).
function uiShapeProblems(s) {
  if (!isObj(s)) return ['ui scenario is not an object'];
  const out = [];
  if (!onlyKeys(s, UI_KEYS)) out.push('ui scenario has an unknown key');
  const list = (v, min, max, what, text) => {
    if (!Array.isArray(v)) { out.push(`${what} must be an array`); return []; }
    if (v.length < min || v.length > max) out.push(`${what} has ${v.length} entries (${min} to ${max})`);
    const texts = v.map(text);
    if (texts.some((t) => t === null)) out.push(`${what} entries must be non-empty strings (max ${UI_LIMITS.entryChars} chars)${what === 'expect' ? ' or { absent: <string> }' : ''}`);
    return texts.filter((t) => t !== null);
  };
  const plain = (t) => (uiText(t) ? t : null);
  const setup = s.setup === undefined ? [] : list(s.setup, UI_LIMITS.setupMin, UI_LIMITS.setupMax, 'setup', plain);
  const steps = list(s.steps, UI_LIMITS.stepsMin, UI_LIMITS.stepsMax, 'steps', plain);
  const expect = list(s.expect, UI_LIMITS.expectMin, UI_LIMITS.expectMax, 'expect', expectText);
  const all = [...setup, ...steps, ...expect];
  if (all.reduce((n, t) => n + Buffer.byteLength(t), 0) > UI_LIMITS.scenarioBytes) out.push(`setup, steps and expect exceed ${UI_LIMITS.scenarioBytes} bytes`);
  if (all.some((t) => UI_SCHEME.test(t))) out.push('a URL scheme appears in a ui string');
  if (s.start !== undefined && (!validUiPath(s.start) || /[<>{}]/.test(s.start))) out.push('start is not a valid page path');
  if (s.viewport !== undefined && !(typeof s.viewport === 'string' && Object.hasOwn(UI_VIEWPORTS, s.viewport))) out.push('viewport must be desktop or mobile');
  return out;
}
export const validUiShape = (s) => uiShapeProblems(s).length === 0;
// Shape, contract binding (U3, U4) and the canary rule (U6). `canary` is the doc's; without a well-formed one the canary rule is skipped.
export function validUiScenario(s, criteria, canary) {
  const out = uiShapeProblems(s);
  if (!isObj(s)) return out;
  const ui = Array.isArray(criteria?.uiContract) ? criteria.uiContract : [];
  if (!ui.length && (criteria?.contract?.length || criteria?.cliContract?.length)) out.push('ui scenario needs a UI contract in the spec');
  if (typeof s.start === 'string' && validUiPath(s.start) && !(ui.length ? matchUiStart(ui, s.start) : s.start === '/')) out.push('start is not a page path listed in the UI contract');
  if (Array.isArray(s.setup) && s.setup.length && typeof canary === 'string' && CANARY.test(canary)) {
    const inSetup = s.setup.some((t) => typeof t === 'string' && t.includes(canary));
    const inExpect = Array.isArray(s.expect) && s.expect.some((e) => (expectText(e) ?? '').includes(canary));
    if (!inSetup || !inExpect) out.push('ui scenario with setup needs the canary in setup and in an expect entry');
  }
  // A marker-bearing absent entry needs the run token gone from the whole page; a marker-bearing presence entry needs it shown.
  if (Array.isArray(s.expect) && typeof canary === 'string' && CANARY.test(canary)) {
    const bears = (e) => (expectText(e) ?? '').includes(canary);
    if (s.expect.some((e) => isObj(e) && bears(e)) && s.expect.some((e) => typeof e === 'string' && bears(e))) out.push('ui scenario expects the marker both present and absent');
  }
  // A stated length ("80 characters in total") must match the literal it describes: an author miscounting a boundary value makes the
  // scenario fail a correct app. Candidates are quoted segments and long unbroken words of the same text.
  for (const t of [...(Array.isArray(s.setup) ? s.setup : []), ...(Array.isArray(s.steps) ? s.steps : [])]) {
    if (typeof t !== 'string') continue;
    const claim = /\b(\d{2,4})[ -](?:characters?|chars?|letters in total)\b/i.exec(t);
    if (!claim) continue;
    const n = Number(claim[1]);
    const lens = [...(t.match(/"[^"]*"/g) ?? []).map((q) => q.length - 2), ...t.split(/\s+/).map((w) => w.replace(/^["'(]+|["'),.;:]+$/g, '').length)];
    if (!lens.includes(n)) out.push(`a step states ${n} characters but no quoted text or word in it has ${n}`);
  }
  return out;
}
const tooDeep = (v, d = 0) => {
  if (d > MAX_DEPTH) return true;
  if (v && typeof v === 'object') return Object.values(v).some((x) => tooDeep(x, d + 1));
  return false;
};
// undefined-valued keys are skipped so the hash survives a JSON round-trip (save -> load).
const canonical = (v) => {
  if (tooDeep(v)) throw new Error('scenario data too deeply nested');
  const walk = (x) => {
    if (Array.isArray(x)) return `[${x.map((e) => (e === undefined || typeof e === 'function' ? 'null' : walk(e))).join(',')}]`;
    if (x && typeof x === 'object') return `{${Object.keys(x).filter((k) => x[k] !== undefined && typeof x[k] !== 'function').sort().map((k) => `${JSON.stringify(k)}:${walk(x[k])}`).join(',')}}`;
    return JSON.stringify(x) ?? 'null';
  };
  return walk(v);
};
// Approval is metadata about the content, not content: it is excluded so approving does not change the hash.
export const scenariosHash = (doc) => {
  const { approved: _a, ...rest } = doc ?? {};
  return `sha256:${createHash('sha256').update(canonical(rest)).digest('hex')}`;
};

// Policy (auto vs human approval) is the caller's job. `approved` is a claim, not proof: the factory run gate must
// re-lint the doc as well as call isCurrentApproved. The approval is bound to the scenario content via scenarios_hash.
export function approve(doc, by) {
  if (typeof by !== 'string' || !BY.test(by)) throw new Error('invalid approver (expected 1-64 chars of [A-Za-z0-9_.@-])');
  return { ...doc, approved: { by, at: new Date().toISOString(), scenarios_hash: scenariosHash(doc) } };
}
// mode: the base config's verification.scenario_approval at the point of use. Under "human", an "auto" approval is not one.
export const isCurrentApproved = (doc, currentHash, mode) => {
  const a = doc?.approved;
  if (typeof currentHash !== 'string' || !currentHash) return false;
  if (!a || typeof a.by !== 'string' || !BY.test(a.by) || typeof a.at !== 'string' || Number.isNaN(Date.parse(a.at))) return false;
  if (mode === 'human' && a.by === 'auto') return false;
  if (typeof doc.criteria_hash !== 'string' || doc.criteria_hash !== currentHash) return false;
  try { return a.scenarios_hash === scenariosHash(doc); } catch { return false; }
};

const segs = (p) => p.split('/');
function matchesContract(contract, method, rawPath) {
  if (typeof method !== 'string' || typeof rawPath !== 'string' || !rawPath.startsWith('/')) return false;
  const p = segs(rawPath.split(/[?#]/)[0]);
  if (p.some((x) => x === '.' || x === '..')) return false;
  return contract.some((c) => {
    if (c.method !== method.toUpperCase()) return false;
    const q = segs(c.path);
    return q.length === p.length && q.every((s, i) => (/^\{[^/}]+\}$/.test(s)
      ? p[i] !== '' && !/%2e|%2f|%5c/i.test(p[i])
      : s === p[i]));
  });
}

const nonEmptyArr = (a) => Array.isArray(a) && a.length > 0;
// Request shapes the checker (apicheck.mjs buildRequest) blocks at run time, refused here so a scenario is never blocked by
// construction: Host, framing and hop-by-hop headers, proxy-* and sec-* headers, and a body on GET or HEAD. Keep in sync.
const REFUSED_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'te', 'trailer', 'keep-alive', 'expect', 'proxy-authorization', 'proxy-connection', 'http2-settings']);
const refusedRequest = (r) => {
  if (r.body !== undefined && ['GET', 'HEAD'].includes(String(r.method).toUpperCase())) return true;
  if (r.headers === undefined) return false;
  if (!r.headers || typeof r.headers !== 'object' || Array.isArray(r.headers)) return true;
  return Object.keys(r.headers).some((n) => REFUSED_HEADERS.has(n.toLowerCase()) || /^(proxy-|sec-)/i.test(n));
};
// api scans what it always did, ui also scans start, cli scans run and assert.
const dataOf = (s) => canonical(s.kind === 'cli' ? [s.setup, s.run, s.assert] : [s.setup, s.request, s.steps, s.expect, s.start]);
const strList = (a) => Array.isArray(a) && a.every((x) => typeof x === 'string' && x.trim() !== '' && x.length <= 500);

// Rule `literal-port`: under app.processes ports are allocated per run, so a scenario that names one (localhost:4000, 127.0.0.1:3000,
// [::1]:80) can never be right. Applies ONLY when the base config uses app.processes (opts.multiProcess). Why not always: a legacy
// single-process config has ONE fixed, configured port (app.base_url), stored legacy sets and fixtures may legitimately carry it, and
// they must keep linting exactly as before. Strings anywhere in the scenario are checked (every kind); the problem never echoes them.
const LITERAL_PORT = /(?:localhost|127\.0\.0\.1|\[::1\]):\d+/i;
const hasLiteralPort = (v, depth = 0) => (typeof v === 'string' ? LITERAL_PORT.test(v)
  : depth > 12 ? false : Array.isArray(v) ? v.some((x) => hasLiteralPort(x, depth + 1))
  : isObj(v) ? Object.values(v).some((x) => hasLiteralPort(x, depth + 1)) : false);

export function lintScenarios(doc, criteria, currentHash, { multiProcess = false } = {}) {
  const problems = [];
  if (!criteria || criteria.ok !== true) {
    const n = Array.isArray(criteria?.errors) ? criteria.errors.length : 0;
    return { ok: false, problems: [`criteria extraction has errors (${n})`] };
  }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.scenarios)) return { ok: false, problems: ['scenario file has no scenarios array'] };
  if (typeof currentHash !== 'string' || typeof doc.criteria_hash !== 'string' || doc.criteria_hash !== currentHash) problems.push('criteria_hash is not current');
  if (typeof doc.canary !== 'string' || !CANARY.test(doc.canary)) problems.push('canary is missing or malformed');

  const required = [...criteria.ac, ...criteria.ec, ...criteria.er].map((x) => x.id);
  const known = new Set(required);
  const counts = new Map(required.map((id) => [id, 0]));
  const seenIds = new Set();
  let canaryHit = false;
  let unsafeCovers = 0;
  const kindsSeen = new Set();

  doc.scenarios.forEach((s, i) => {
    const label = s && typeof s.id === 'string' && SCEN_ID.test(s.id) ? s.id : `#${i + 1}`;
    if (!s || typeof s !== 'object') { problems.push(`scenario ${label}: not an object`); return; }
    if (tooDeep(s)) { problems.push(`scenario ${label}: data too deeply nested`); return; }
    if (typeof s.id !== 'string' || !SCEN_ID.test(s.id)) problems.push(`scenario ${label}: id is missing or not of the form S-<n>`);
    else if (seenIds.has(s.id)) problems.push(`scenario ${label}: duplicate id`);
    else seenIds.add(s.id);

    if (!nonEmptyArr(s.covers)) problems.push(`scenario ${label}: covers is empty`);
    else for (const c of new Set(s.covers)) {
      if (typeof c === 'string' && known.has(c)) counts.set(c, counts.get(c) + 1);
      else if (typeof c === 'string' && CRIT_ID.test(c)) problems.push(`scenario ${label}: covers unknown criterion ${c}`);
      else unsafeCovers++;
    }

    if (typeof s.kind === 'string') kindsSeen.add(s.kind);
    if (multiProcess && hasLiteralPort(s)) problems.push(`scenario ${label}: literal-port: a scenario must not name a port (ports are allocated per run)`);
    if (s.kind === 'api') {
      const r = s.request;
      if (!r || typeof r !== 'object' || !nonEmptyArr(s.assert)) problems.push(`scenario ${label}: api scenario needs request and assert`);
      else {
        if (!matchesContract(criteria.contract, r.method, r.path)) problems.push(`scenario ${label}: api request is not an endpoint in the HTTP contract`);
        const bad = s.assert.filter((a) => !validAssertion(a)).length;
        if (bad) problems.push(`scenario ${label}: ${bad} assertion(s) are not a recognised shape`);
        if (!s.assert.some((a) => validAssertion(a) && 'status' in a)) problems.push(`scenario ${label}: api scenario needs a status assertion`);
        if (refusedRequest(r)) problems.push(`scenario ${label}: api request has a refused header or a body on GET/HEAD`);
      }
      if (s.setup !== undefined) {
        if (!Array.isArray(s.setup)) problems.push(`scenario ${label}: setup must be an array of requests`);
        else s.setup.forEach((e, k) => {
          if (!e || typeof e !== 'object' || Array.isArray(e) || !matchesContract(criteria.contract, e.method, e.path)) problems.push(`scenario ${label}: setup request ${k + 1} is not an endpoint in the HTTP contract`);
          else if (refusedRequest(e)) problems.push(`scenario ${label}: setup request ${k + 1} has a refused header or a body on GET/HEAD`);
        });
      }
    } else if (s.kind === 'ui') {
      for (const p of validUiScenario(s, criteria, doc.canary)) problems.push(`scenario ${label}: ${p}`);
    } else if (s.kind === 'cli') lintCli(s, label, criteria, problems);
    else problems.push(`scenario ${label}: kind must be api, ui or cli`);

    if (typeof doc.canary === 'string' && CANARY.test(doc.canary) && dataOf(s).includes(doc.canary)) canaryHit = true;
  });

  const uiCount = doc.scenarios.filter((s) => s && s.kind === 'ui').length;
  if (uiCount > UI_LIMITS.scenariosPerFeature) problems.push(`has ${uiCount} ui scenarios (max ${UI_LIMITS.scenariosPerFeature})`);
  // api plus cli is refused by the verifier (scenarioPlan), as before; the lint adds the ui combinations (U5).
  if (kindsSeen.has('cli') && kindsSeen.has('ui')) problems.push('scenario set mixes kinds (allowed: all api, all cli, all ui, or api plus ui)');
  if (unsafeCovers) problems.push(`${unsafeCovers} covers entr${unsafeCovers === 1 ? 'y is' : 'ies are'} not a criterion ID`);
  for (const [id, n] of counts) {
    if (n === 0) problems.push(`${id} is not covered`);
    else if (n > 3) problems.push(`${id} has ${n} scenarios (max 3)`);
  }
  if (CANARY.test(doc.canary ?? '') && !canaryHit) problems.push('canary does not appear in any scenario data');
  return { ok: problems.length === 0, problems };
}

const KEY_PART = /^[A-Za-z0-9._-]+$/;
export function checkRepoKey(k) {
  const parts = typeof k === 'string' ? k.split('__') : [];
  if (parts.length !== 2 || !parts.every((x) => KEY_PART.test(x) && x !== '.' && x !== '..')) throw new Error('invalid repo key (expected <owner>__<repo>)');
}
export function scenarioPath(repoKeyStr, featureId) {
  checkRepoKey(repoKeyStr);
  if (typeof featureId !== 'string' || !FEATURE_ID.test(featureId)) throw new Error('invalid feature id (expected FEATURE-<n>)');
  return path.join(factoryHome(), 'scenarios', repoKeyStr, `${featureId}.json`);
}
export function saveScenarios(repoKeyStr, featureId, doc) {
  const file = scenarioPath(repoKeyStr, featureId);
  if (!doc || doc.feature !== featureId) throw new Error('scenario doc feature does not match the feature id');
  // Private directory tree (0700) for what we create; writeJsonAtomic refuses symlinked dirs afterwards.
  const root = path.join(factoryHome(), 'scenarios');
  for (const d of [root, path.dirname(file)]) {
    try { if (!fs.lstatSync(d).isSymbolicLink()) continue; } catch { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); continue; }
    throw new Error('refusing to write: scenarios directory is a symlink');
  }
  writeJsonAtomic(file, doc);
}
// null = missing; throws (without file contents) when the file exists but is not valid JSON.
export function loadScenarios(repoKeyStr, featureId) {
  const file = scenarioPath(repoKeyStr, featureId);
  if (!fs.existsSync(file)) return null;
  const doc = readJson(file);
  if (doc === null) throw new Error(`scenario file for ${featureId} is corrupt`);
  return doc;
}
