// Factory driver decision table: pure functions, no I/O. Implements the "Driver actions" table and the "Crash and resume" rules of
// docs/factory/specs/phase-1-verification-gate.md, as amended by phase-2-run-control.md P2.4 (interrupted is not crashed). The caller (factory.mjs) executes the returned action and feeds the step's
// result back in. The feature passed in is in the state the queue holds when the decision is made, i.e. after `deliver` (or the
// driver) applied the last step's own transition. Anything unknown (state, result, fact, limit) holds: fail closed.
import crypto from 'node:crypto';
import { TRANSITIONS, ACTIVE, overrideValid } from './queue.mjs';

export const ACTIONS = Object.freeze(['next', 'build', 'built', 'pr', 'ci', 'fix_ci', 'verify', 'verified', 'fix_verify', 'push', 'merge', 'block', 'hold', 'stop', 'interrupt']);
export const BRIEFS = Object.freeze(['build', 'local_fix', 'antigaming_fix', 'ci_fix', 'symptom_fix']);
// Every step result the driver understands, as { step, kind }. `error`: the deliver command died (exit 1) or the step failed.
export const RESULTS = Object.freeze({
  // stopped: the run's stop flag ended the session; budget: a runaway-guard cap ({ scope: 'feature' | 'day' }) ended or refused it.
  session: Object.freeze(['done', 'blocked', 'usage_limit', 'max_turns', 'timeout', 'no_result', 'other', 'settings_unsafe', 'spawn_failed', 'unsafe_binary', 'stopped', 'budget']),
  antigaming: Object.freeze(['fix']), // G2/G3 at built; G1/G4/G5 continue inside the built step (f.antigaming_hold), clean ones are not reported
  next: Object.freeze(['ok', 'error']),
  built: Object.freeze(['ok', 'local_check_failed', 'error']),
  pr: Object.freeze(['ok', 'error']),
  // stopped: `factory stop --now` ended the CI wait (the deliver ci child was killed); the feature stays in pr_open.
  ci: Object.freeze(['passed', 'unverified-allowed', 'failed', 'timeout', 'unconfirmed', 'error', 'stopped']),
  fix: Object.freeze(['ok', 'error']),
  push: Object.freeze(['ok', 'error']),
  // evaluator_fault: a ui run faulted twice in a row (U21, U34): no verdict, no fix round; the feature is held (the second time, blocked: U52).
  // infra_fault (phase 1c): a driver-side service fault (Docker) on both attempts of one verification: no verdict, no fix round.
  // docker_unreachable: app.services is configured and Docker could not be reached; verification refused before anything ran.
  verify: Object.freeze(['pass', 'fail', 'threw', 'evaluator_fault', 'infra_fault', 'docker_unreachable']),
  verified: Object.freeze(['ok', 'error']),
  merge: Object.freeze(['merged', 'stale', 'updated', 'held', 'blocked', 'error']),
  block: Object.freeze(['ok', 'error']),
});
export const AG_FIX_ATTEMPTS = 1; // P1.3: G2/G3 at built get one "builder fix attempt"
export const MAX_RESUMES = 3; // default cap on restarts of one feature (run.max_resumes overrides)
export const MAX_TIMEOUTS = 3; // a step whose session timed out this many times (f.timeouts) blocks instead of continuing
export const MAX_INFRA_HOLDS = 2; // phase 1c: infra holds of one feature (f.infra_holds); with this many, verification is refused
const BUDGET_SCOPES = new Set(['feature', 'day']);

const USAGE_KINDS = new Set(['session', 'weekly', 'model', 'rate']); // limits.mjs classifyFailure kinds
const SHA = /^[0-9a-f]{40}$/;
const G_ID = /^G[1-7]$/;
const own = (o, k) => o !== null && typeof o === 'object' && Object.hasOwn(o, k);
const knownState = (s) => typeof s === 'string' && Object.hasOwn(TRANSITIONS, s);
const isCount = (n) => Number.isInteger(n) && n >= 0;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
export const isoOrNull = (v) => (typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);
const cut = (s, n = 200) => { const t = String(s).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

const hold = (kind, reason, extra = {}) => ({ do: 'hold', kind, reason: cut(reason), ...extra, attention: true });
const stop = (kind, reason, extra = {}) => ({ do: 'stop', kind, reason: cut(reason), ...extra });
const block = (reason) => ({ do: 'block', reason: cut(reason), attention: true });
const next = (run) => (typeof run?.stop === 'string' && run.stop ? stop('run_stop', run.stop) : { do: 'next' });
// Phase 1c: verification of a ci_passed feature, unless its infra holds are used up (the third attempt is refused: the feature
// waits for a person under hold kind infra_limit; `deliver retry` of that hold resets f.infra_holds). An unknown counter holds.
const verifyOrRefuse = (f) => {
  const n = f.infra_holds ?? 0;
  if (!isCount(n)) return hold('limits', 'infra hold counter unknown');
  if (n >= MAX_INFRA_HOLDS) return hold('infra_limit', `the service infrastructure (Docker) faulted on ${n} verifications of this feature: refusing another attempt; a person checks Docker`);
  return { do: 'verify' };
};

// Can the driver's `hold` action of this kind park this state in awaiting_human? On a state that cannot (queued, built, and
// building/fixing) the caller writes the attention entry and stops the run, leaving the state. building and fixing have the edge
// only for a run-control budget hold, which is not a driver `hold` action; ci_failed and verify_failed only for the convergence
// stop (kind no_progress, Phase 4): `deliver hold` refuses every other kind there too.
const BUDGET_ONLY = new Set(['building', 'fixing']);
const NO_PROGRESS_ONLY = new Set(['ci_failed', 'verify_failed']);
export const NO_PROGRESS = 'no_progress';
export const canHold = (state, kind) => knownState(state) && !BUDGET_ONLY.has(state) && TRANSITIONS[state].includes('awaiting_human')
  && (!NO_PROGRESS_ONLY.has(state) || kind === NO_PROGRESS);

// Convergence stop (Phase 4, Ruling 8). A failure signature is a hash of driver-owned data only: the cleaned names of the failing CI
// checks, or `<scenario id>:<family word or status>` of a failed verdict. The driver records failEntry() = { sig, round: f.fix_rounds,
// items, hidden } at each CI failure and failed verdict (f.fail_sigs, at most FAIL_SIGS_KEPT); the last two equal with a fix round
// between them means the round changed nothing, and the feature is held (no_progress) instead of getting another round. Nothing from
// scenario text, agent output or CI logs is ever an item. CI check names come from the PR's workflow files, which the builder can
// edit: `sig` covers every cleaned name, but only names on a strict allow-list (SAFE_NAME: no markup, no URL) are stored in `items`
// and shown in the hold reason and the attention row; the rest are counted in `hidden`.
export const FAIL_SIGS_KEPT = 4;
const MAX_ITEMS = 20; // shown
const MAX_HASHED = 200; // hashed: sorted and de-duplicated first, so the same failures always hash the same
export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._,\/()+#@-]{0,79}$/;
const VERIFY_ITEM = /^S-\d{1,4}:[a-z]{1,16}$/;
// Not shown either: a bare www. host (autolinked by GFM) and anything that looks like a credential (a known token prefix, or a run of
// 24+ word characters mixing letters and digits).
const SECRETISH = /(?:^|[^A-Za-z0-9])(?:gh[pousr]_|github_pat_|glpat-|sk-|xox[abprs]-|AKIA)|(?=[A-Za-z0-9_]*\d)(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{24,}/;
const showable = (kind, x) => typeof x === 'string' && (kind === 'verify' ? VERIFY_ITEM.test(x) : SAFE_NAME.test(x) && !/www\./i.test(x) && !SECRETISH.test(x));
const SIG = /^(ci|verify):[0-9a-f]{16}$/;
const SCEN = /^S-\d{1,4}$/; // scenarios.mjs SCEN_ID
const FAMILY = /^[a-z]{1,16}$/; // a fixed family word (CLI_FAMILIES, UI_FAMILIES); anything else falls back to the status word
const UNSAFE = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]+', 'g');
const cleanItem = (s, n = 80) => String(s).replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const uniqSorted = (items) => [...new Set(items)].sort();
export const failSig = (kind, items) => `${kind}:${crypto.createHash('sha256').update(JSON.stringify(uniqSorted(items))).digest('hex').slice(0, 16)}`;
// The failing CI check names, cleaned (control and bidi characters), sorted and de-duplicated, at most MAX_HASHED: the hash input.
export const ciItems = (names) => uniqSorted((Array.isArray(names) ? names : []).filter((n) => typeof n === 'string').map((n) => cleanItem(n, 200)).filter(Boolean)).slice(0, MAX_HASHED);
// The fail_sigs entry for one failure: the signature over every item; only showable items are kept (at most MAX_ITEMS), the rest
// counted. No items (no check name reported): sig null, which never matches.
export function failEntry(kind, items, round) {
  const all = uniqSorted((Array.isArray(items) ? items : []).filter((x) => typeof x === 'string')).slice(0, MAX_HASHED);
  const shown = all.filter((x) => showable(kind, x)).slice(0, MAX_ITEMS);
  return { sig: all.length ? failSig(kind, all) : null, round, items: shown, hidden: all.length - shown.length };
}
// What the hold reason and the attention row say: the shown items (checked against the allow-list again: the queue may have been
// edited), then `+N other check(s)` or `+N other scenario(s)` for the rest.
export function itemsText(kind, items, hidden) {
  const list = Array.isArray(items) ? items : [];
  const shown = list.filter((x) => showable(kind, x)).slice(0, MAX_ITEMS);
  const n = (isCount(hidden) ? hidden : 0) + (list.length - shown.length);
  const parts = [...shown, ...(n > 0 ? [`+${n} other ${kind === 'verify' ? 'scenario(s)' : 'check(s)'}`] : [])];
  return parts.join(', ') || '(not recorded)';
}
// `<id>:<family|fail|blocked|flaky>` for each non-passing result with a well-formed scenario id; families: { id: word } or null.
export function verifyItems(results, families) {
  const fam = families && typeof families === 'object' && !Array.isArray(families) ? families : null;
  const out = [];
  for (const r of Array.isArray(results) ? results : []) {
    if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !SCEN.test(r.id)) continue;
    if (r.status === 'pass' && r.flaky !== true) continue;
    // Flaky (the two runs disagreed, verify.mjs) is its own item: a fix that turns a steady failure into a flaky one is progress.
    const w = r.flaky === true ? 'flaky' : fam && Object.hasOwn(fam, r.id) && typeof fam[r.id] === 'string' && FAMILY.test(fam[r.id]) ? fam[r.id]
      : r.status === 'blocked' ? 'blocked' : 'fail';
    out.push(`${r.id}:${w}`);
  }
  return uniqSorted(out).slice(0, MAX_ITEMS);
}
const sigEntry = (e) => e !== null && typeof e === 'object' && !Array.isArray(e) && own(e, 'sig') && own(e, 'round') && typeof e.sig === 'string' && SIG.test(e.sig) && isCount(e.round);
// The last two recorded failures, when they have the same signature (of `kind` when given) and a fix round ran between them.
// Anything malformed is false (never a throw): fail_sigs may come from a hand-edited or older state file.
export function converged(f, kind) {
  try {
    const s = f !== null && typeof f === 'object' && own(f, 'fail_sigs') ? f.fail_sigs : null;
    if (!Array.isArray(s) || s.length < 2) return false;
    const prev = s[s.length - 2]; const last = s[s.length - 1];
    if (!sigEntry(prev) || !sigEntry(last) || prev.sig !== last.sig || !(last.round > prev.round)) return false;
    return kind === undefined || last.sig.startsWith(`${kind}:`);
  } catch { return false; }
}

// The fix brief of a `fixing` feature, from the state it was in before its last "fixing" history entry.
export function fixKind(f) {
  const h = Array.isArray(f?.history) ? f.history : [];
  for (let i = h.length - 1; i >= 0; i--) {
    if (h[i]?.state !== 'fixing') continue;
    const prev = h[i - 1]?.state;
    // awaiting_human -> fixing is only deliver unhold (a released budget hold): the same fix step, so its kind is the kind of the
    // fixing entry the hold was taken from.
    if (prev === 'awaiting_human' && h[i - 2]?.state === 'fixing') continue;
    return prev === 'ci_failed' ? 'ci_fix' : prev === 'verify_failed' ? 'symptom_fix' : null;
  }
  return null;
}

// runSession() result + readBuilderResult() -> { step: 'session', kind, question?, keys?, limit?, resetAt? }.
// A usage limit keeps the classifier's kind as `limit` (session, weekly, model, rate) for routeInterruption (interrupt.mjs).
export function sessionResult(run, builder) {
  const r = { step: 'session' };
  if (!run || run.ok !== true) {
    const k = run?.failure?.kind;
    if (USAGE_KINDS.has(k)) return { ...r, kind: 'usage_limit', limit: k, resetAt: isoOrNull(run.failure.resetAt) };
    if (k === 'settings_unsafe') return { ...r, kind: k, keys: Array.isArray(run.failure.keys) ? [...run.failure.keys] : [] };
    return { ...r, kind: typeof k === 'string' && RESULTS.session.includes(k) && !['done', 'blocked', 'usage_limit', 'budget'].includes(k) ? k : 'other' };
  }
  if (builder?.status === 'done') return { ...r, kind: 'done' };
  return { ...r, kind: 'blocked', question: typeof builder?.question === 'string' && builder.question ? builder.question : 'no_result' };
}

const validResult = (last) => last === null || (own(last, 'step') && own(last, 'kind') && typeof last.step === 'string'
  && Object.hasOwn(RESULTS, last.step) && RESULTS[last.step].includes(last.kind));
const is = (last, step, ...kinds) => last !== null && last.step === step && kinds.includes(last.kind);

// The settings lint names user-settings keys; only their top-level category is repeated (no env names, no values).
function categories(keys) {
  const out = new Set();
  for (const k of Array.isArray(keys) ? keys : []) {
    const c = String(k).split(/[.\s(]/)[0].replace(/[^A-Za-z0-9_-]/g, '');
    if (c) out.add(c.slice(0, 32));
    if (out.size >= 6) break;
  }
  return [...out];
}

// Fix-round budget: null when the run's limit or the feature's counter is unknown (the caller holds).
function roundsLeft(f, run) {
  const max = run?.max_fix_rounds;
  if (!isCount(max) || !isCount(f.fix_rounds)) return null;
  return f.fix_rounds < max;
}
function fixOrBlock(f, run, what) {
  const left = roundsLeft(f, run);
  if (left === null) return hold('limits', 'fix-round limit or counter unknown: not starting a fix round');
  if (!left) return block(`${what} still failing after ${f.fix_rounds} fix round(s)`);
  const kind = what === 'CI' ? 'ci' : 'verify';
  if (converged(f, kind)) {
    const last = f.fail_sigs[f.fail_sigs.length - 1];
    const list = Array.isArray(last.items) ? last.items : [];
    const items = list.filter((x) => showable(kind, x)).slice(0, MAX_ITEMS);
    const hidden = (isCount(last.hidden) ? last.hidden : 0) + (list.length - items.length);
    return hold(NO_PROGRESS, `${what} failed the same way after fix round ${last.round}: ${itemsText(kind, items, hidden)}; a person looks at it`, { of: kind, items, hidden });
  }
  return what === 'CI' ? { do: 'fix_ci', brief: 'ci_fix' } : { do: 'fix_verify', brief: 'symptom_fix' };
}

// Anti-gaming G1/G4/G5 fired at built: the PR is opened, then held at pr_open until a person overrides exactly that sha and those ids.
function agHold(f) {
  if (!own(f, 'antigaming_hold') || f.antigaming_hold === undefined || f.antigaming_hold === null) return null;
  const h = f.antigaming_hold;
  const ok = h && typeof h === 'object' && !Array.isArray(h) && typeof h.sha === 'string' && SHA.test(h.sha) && Array.isArray(h.ids) && h.ids.length > 0 && h.ids.every((x) => typeof x === 'string' && G_ID.test(x));
  if (!ok) return hold('antigaming', 'anti-gaming hold record is malformed: a person reviews the PR');
  if (overrideValid(f, h.sha, h.ids)) return null;
  const ids = [...new Set(h.ids)].sort();
  return hold('antigaming', `anti-gaming checks ${ids.join(', ')} fired at built: a person reviews the PR (deliver retry --note)`, { ids, sha: h.sha });
}
const ci = (f, extra = {}) => agHold(f) ?? { do: 'ci', ...extra };

// The interrupted-step record (f.interrupted, set by the driver or by `deliver unhold`): 'none' when absent, 'bad' when it is
// malformed or names a step that is not this state's (building <-> build, fixing <-> fix), else the step. An interrupted step is
// not a crash: it continues with the continue brief, uses no fix round and does not count toward the resume cap.
const STEP_OF = { building: 'build', fixing: 'fix' };
function interruptedStep(f) {
  if (!own(f, 'interrupted') || f.interrupted === undefined || f.interrupted === null) return 'none';
  const i = f.interrupted;
  if (typeof i !== 'object' || Array.isArray(i) || i.step !== STEP_OF[f.state]) return 'bad';
  return i.step;
}
const badInterrupted = (f) => hold('inconsistent', `the interrupted-step record does not fit a feature in "${f.state}"`);

// nextAction(feature, lastResult, run?) -> { do, reason?, kind?, brief?, ids?, sha?, resetAt?, attention? }
//   lastResult: null (nothing ran yet in this state) or { step, kind, ... } from RESULTS (see sessionResult for sessions).
//   run: { max_fix_rounds, stop } from the queue: max_fix_rounds is q.max_fix_rounds, stop is runStop(q) (stop flag or breaker).
function decide(f, lastResult, run) {
  if (!f || typeof f !== 'object' || !knownState(f.state)) return hold('unknown_state', `unknown feature state "${cut(f?.state ?? '', 40)}"`);
  if (!validResult(lastResult)) return hold('unknown_result', 'unknown step result');
  const last = lastResult;
  const st = f.state;

  // Interruptions and environment failures of any session, in any state. Phase 2 amends Phase 1's table: limit, budget, stop and
  // timeout go to interrupted handling (the caller's `interrupt` action keeps the work and decides wait/retry/stop); a session that
  // ended without a result (other, no_result) still stops the run, never waits.
  if (last?.step === 'session') {
    if (last.kind === 'usage_limit') {
      if (!USAGE_KINDS.has(last.limit)) return hold('unknown_result', 'a usage limit of an unknown kind');
      return { do: 'interrupt', kind: 'usage_limit', limit: last.limit, resetAt: isoOrNull(last.resetAt) };
    }
    if (last.kind === 'timeout') {
      const n = f.timeouts ?? 0;
      if (!isCount(n)) return hold('limits', 'session timeout counter unknown');
      if (n >= MAX_TIMEOUTS) return block(`the session timed out ${n} times`);
      return { do: 'interrupt', kind: 'timeout' };
    }
    if (last.kind === 'stopped') return { do: 'interrupt', kind: 'stop' };
    if (last.kind === 'budget') {
      if (!BUDGET_SCOPES.has(last.scope)) return hold('unknown_result', 'a budget result of an unknown scope');
      return { do: 'interrupt', kind: 'budget', scope: last.scope };
    }
    // The driver kept its work (WIP commit, f.interrupted) before deciding: the run stops without waiting, the next run continues.
    if (['no_result', 'other'].includes(last.kind)) return stop('interrupted', 'the session ended without a result: its work is kept on the branch and the run stops');
    if (last.kind === 'settings_unsafe') return hold('settings_unsafe', `user Claude settings are unsafe for unattended sessions (${categories(last.keys).join(', ') || 'unknown'}): fix them, then run again`);
    if (last.kind === 'spawn_failed' || last.kind === 'unsafe_binary') return hold('environment', last.kind === 'spawn_failed' ? 'the claude binary could not be started' : 'the claude binary resolves inside the session working directory');
    if (st !== 'building' && st !== 'fixing') return hold('inconsistent', `a builder session result for a feature in "${st}"`);
  }
  // A stopped CI wait (stop --now) is an interruption too: the run stops and the feature continues from CI next time.
  if (last?.step === 'ci' && last.kind === 'stopped') return { do: 'interrupt', kind: 'stop' };
  if (last && last.kind === 'error') return hold('error', `the ${last.step} step failed: a person looks at it`);

  switch (st) {
    case 'queued':
      return last === null ? next(run) : hold('inconsistent', `a ${last.step} result for a queued feature`);

    case 'building': {
      const ist = interruptedStep(f);
      if (ist === 'bad') return badInterrupted(f);
      if (last === null && ist !== 'none') return { do: 'build', brief: 'build', continue: true };
      if (last === null || is(last, 'next', 'ok')) return { do: 'build', brief: 'build' };
      if (is(last, 'session', 'done')) return { do: 'built' };
      if (is(last, 'session', 'blocked')) return block(`builder blocked: ${last.question || 'no_question'}`);
      if (is(last, 'session', 'max_turns')) return block('builder blocked: no_result (max turns)');
      if (is(last, 'antigaming', 'fix')) {
        const n = f.ag_fix_attempts ?? 0;
        if (!isCount(n)) return hold('limits', 'anti-gaming fix attempt counter unknown');
        const ids = Array.isArray(last.ids) ? [...new Set(last.ids.filter((x) => typeof x === 'string' && G_ID.test(x)))].sort() : [];
        if (n >= AG_FIX_ATTEMPTS) return block(`anti-gaming checks ${ids.join(', ') || 'G2/G3'} still fire after a builder fix attempt`);
        return { do: 'build', brief: 'antigaming_fix', ids };
      }
      if (is(last, 'built', 'local_check_failed')) {
        const max = run?.max_fix_rounds; const n = f.local_attempts ?? 0;
        if (!isCount(max) || !isCount(n)) return hold('limits', 'local-check attempt limit or counter unknown');
        if (n > max + 1) return block(`local checks still failing after ${n} attempts`);
        return { do: 'build', brief: 'local_fix' };
      }
      return hold('inconsistent', `a ${last.step} ${last.kind} result for a building feature`);
    }

    case 'built':
      if (last === null || is(last, 'built', 'ok')) return { do: 'pr' };
      return hold('inconsistent', `a ${last.step} ${last.kind} result for a built feature`);

    case 'pr_open':
      if (last === null || is(last, 'pr', 'ok') || is(last, 'push', 'ok') || is(last, 'merge', 'stale', 'updated')) return ci(f);
      if (is(last, 'ci', 'timeout')) return ci(f, { reason: 'CI still running: wait again within the CI budget' });
      return hold('inconsistent', `a ${last.step} ${last.kind} result for a feature in pr_open`);

    case 'ci_failed':
      if (last === null || is(last, 'ci', 'failed')) return fixOrBlock(f, run, 'CI');
      return hold('inconsistent', `a ${last.step} ${last.kind} result for a feature in ci_failed`);

    case 'fixing': {
      const brief = fixKind(f);
      if (!brief) return hold('inconsistent', 'fixing, but the history does not say whether CI or verification failed');
      const ist = interruptedStep(f);
      if (ist === 'bad') return badInterrupted(f);
      if (last === null && ist !== 'none') return { do: 'build', brief, continue: true };
      if (last === null || is(last, 'fix', 'ok')) return { do: 'build', brief };
      if (is(last, 'session', 'done')) return { do: 'push' };
      if (is(last, 'session', 'blocked')) return block(`builder blocked: ${last.question || 'no_question'}`);
      if (is(last, 'session', 'max_turns')) return block('builder blocked: no_result (max turns)');
      return hold('inconsistent', `a ${last.step} ${last.kind} result for a fixing feature`);
    }

    case 'ci_passed':
      if (last === null || is(last, 'ci', 'passed', 'unverified-allowed')) return verifyOrRefuse(f);
      if (is(last, 'verify', 'pass')) return { do: 'verified' };
      if (is(last, 'verify', 'fail')) return fixOrBlock(f, run, 'verification');
      if (is(last, 'verify', 'threw')) return hold('verification', 'verification could not run to a verdict (busy port, app did not exit, escaped process or unsupported scenario): no fix round used');
      if (is(last, 'verify', 'evaluator_fault')) {
        // U52: f.evaluator_holds counts the evaluator holds of this feature across shas; the second one blocks instead, so a builder
        // cannot cycle a feature through holds.
        const n = f.evaluator_holds ?? 0;
        if (!isCount(n)) return hold('limits', 'evaluator hold counter unknown');
        if (n >= 1) return block('the UI evaluator could not verify this feature twice');
        return hold('evaluator', 'the UI evaluator faulted twice in a row (environment or reply format): a person looks at it; no fix round used');
      }
      if (is(last, 'verify', 'docker_unreachable')) return hold('docker', 'Docker is not reachable and this repository\'s app.services needs it: start Docker, then retry the feature; no fix round used');
      if (is(last, 'verify', 'infra_fault')) {
        // Phase 1c: a driver-side service fault (retried once inside verification) never costs a fix round and is never a verdict.
        // The hold is counted (f.infra_holds, by the caller); at MAX_INFRA_HOLDS the next attempt is refused (verifyOrRefuse).
        const n = f.infra_holds ?? 0;
        if (!isCount(n)) return hold('limits', 'infra hold counter unknown');
        return hold('infra', 'the service infrastructure (Docker) faulted twice in a row during verification: a person looks at it; no fix round used', { count: true });
      }
      return hold('inconsistent', `a ${last.step} ${last.kind} result for a feature in ci_passed`);

    case 'verify_failed':
      if (last === null || is(last, 'verify', 'fail')) return fixOrBlock(f, run, 'verification');
      return hold('inconsistent', `a ${last.step} ${last.kind} result for a feature in verify_failed`);

    case 'verified':
      // Only straight after posting the status: with no result (a restart or a fresh pick) the verdict must be re-checked
      // against the PR head first, which is resumeAction's rule.
      if (is(last, 'verified', 'ok')) return { do: 'merge' };
      if (last === null) return hold('inconsistent', 'verified with no step result: resume through the restart rules (verdict re-checked against the PR head)');
      return hold('inconsistent', `a ${last.step} ${last.kind} result for a verified feature`);

    case 'awaiting_human':
      if (is(last, 'ci', 'unconfirmed')) return stop('ci_unconfirmed', typeof run?.stop === 'string' && run.stop ? run.stop : 'CI is unconfirmed: no required check reported', { attention: true });
      if (is(last, 'merge', 'held')) return hold(typeof f.hold_kind === 'string' && f.hold_kind ? cut(f.hold_kind, 32) : 'merge', f.reason ? `merge held: ${f.reason}` : 'merge held for a person');
      return next(run);

    default: // blocked, skipped, merged: nothing more for this feature
      return next(run);
  }
}

// Facts the caller gathers on restart (all optional; one a rule needs and that is missing or malformed holds):
//   branch_exists: bool, ahead: commits of the feature branch ahead of origin/<base>, dirty: bool (clone working tree),
//   head: 40-hex sha of the local feature branch, result: 'done' | 'blocked' | 'absent' (readBuilderResult; absent = no file),
//   pr_exists: bool, pr_head: 40-hex sha GitHub reports for the PR head,
//   verdict: 'pass' | 'fail' | 'absent' | 'mismatch' (stored verdict for pr_head checked against the current hashes),
//   orphans_alive: process groups from the old lock still alive after killOrphans, leftover_worktrees: evaluation worktrees left,
//   resumes: how many times this feature was already resumed after a crash. These last three are REQUIRED for every state.
// A building or fixing feature with f.interrupted ended its step knowingly (limit, budget, stop, timeout): it is not a crash, so
// the resume cap does not apply and the step continues from the branch (continue: true) instead of a reset rebuild.
const FACT_TYPES = {
  branch_exists: (v) => typeof v === 'boolean', dirty: (v) => typeof v === 'boolean', pr_exists: (v) => typeof v === 'boolean',
  ahead: isCount, orphans_alive: isCount, leftover_worktrees: isCount, resumes: isCount,
  head: (v) => v === null || (typeof v === 'string' && SHA.test(v)), pr_head: (v) => v === null || (typeof v === 'string' && SHA.test(v)),
  result: (v) => ['done', 'blocked', 'absent'].includes(v), verdict: (v) => ['pass', 'fail', 'absent', 'mismatch'].includes(v),
};
const need = (facts, ...keys) => keys.every((k) => own(facts, k) && FACT_TYPES[k](facts[k]));

// resumeAction(feature, facts, run?) -> same shape as nextAction; adds `reset: true` (reset the branch to base first),
// `reopen: true` (ci_passed/verified -> pr_open first, then CI and verification again) and `continue: true` (interrupted step).
function resume(f, facts, run) {
  if (!facts || typeof facts !== 'object' || Array.isArray(facts)) return hold('unknown_result', 'no restart facts');
  if (!f || typeof f !== 'object' || !knownState(f.state)) return hold('unknown_state', `unknown feature state "${cut(f?.state ?? '', 40)}"`);
  for (const k of Object.keys(FACT_TYPES)) if (own(facts, k) && facts[k] !== undefined && !FACT_TYPES[k](facts[k])) return hold('unknown_result', `restart fact ${k} is malformed`);
  // Leftovers from the lock first: nothing resumes while a process or worktree from the dead run may still act.
  if (!need(facts, 'orphans_alive', 'leftover_worktrees', 'resumes')) return hold('unknown_result', 'restart facts orphans_alive, leftover_worktrees and resumes are required');
  const maxResumes = run?.max_resumes === undefined ? MAX_RESUMES : run.max_resumes;
  if (!isCount(maxResumes)) return hold('limits', 'resume limit unknown');
  if (facts.orphans_alive > 0 || facts.leftover_worktrees > 0) return stop('leftovers', 'process groups or evaluation worktrees from the earlier run are still present: remove them first', { attention: true });

  const ist = Object.hasOwn(STEP_OF, f.state) ? interruptedStep(f) : 'none';
  if (ist === 'bad') return badInterrupted(f);
  // A feature that keeps crashing the driver is not resumed forever (an interrupted step is not a crash).
  if (ACTIVE.includes(f.state) && ist === 'none' && facts.resumes >= maxResumes) return hold('resume_loop', `resumed ${facts.resumes} times already: a person looks at it`);

  switch (f.state) {
    case 'building':
      if (!need(facts, 'branch_exists', 'result', 'dirty')) return hold('unknown_result', 'restart facts for building are missing');
      if (facts.branch_exists && need(facts, 'ahead') && facts.ahead >= 1 && facts.result === 'done' && !facts.dirty) return { do: 'built' };
      if (facts.branch_exists && !need(facts, 'ahead')) return hold('unknown_result', 'restart fact ahead is missing');
      if (facts.result === 'blocked') return block('builder blocked (result found after a restart)'); // the "builder blocked" row
      // Interrupted: keep the branch (WIP commit included) and continue; with no branch left there is nothing to continue from.
      if (ist !== 'none' && facts.branch_exists) return { do: 'build', brief: 'build', continue: true };
      return { do: 'build', brief: 'build', reset: true };

    case 'built':
      if (!need(facts, 'branch_exists', 'head') || !facts.branch_exists || !facts.head) return hold('unknown_result', 'the feature branch cannot be found');
      if (facts.head !== f.built_sha) return hold('inconsistent', 'the branch has commits after built was recorded');
      return { do: 'pr' };

    case 'pr_open':
      if (!need(facts, 'pr_exists') || !facts.pr_exists) return hold('inconsistent', 'the pull request cannot be found');
      return ci(f);

    case 'fixing': {
      const brief = fixKind(f);
      if (!brief) return hold('inconsistent', 'fixing, but the history does not say whether CI or verification failed');
      if (!need(facts, 'branch_exists', 'head', 'dirty') || !facts.branch_exists || !facts.head) return hold('unknown_result', 'the feature branch cannot be found');
      const ciHead = f.pr?.head_sha;
      if (typeof ciHead !== 'string' || !SHA.test(ciHead)) return hold('inconsistent', 'the head of the last CI run is not recorded');
      // A moved head is pushed only when the fix session finished (result done): a crash mid-session leaves partial commits.
      if (facts.head !== ciHead && !facts.dirty && facts.result === 'done') return { do: 'push' };
      return ist !== 'none' ? { do: 'build', brief, continue: true } : { do: 'build', brief };
    }

    case 'ci_passed':
    case 'verified': {
      if (!need(facts, 'pr_exists', 'pr_head', 'verdict') || !facts.pr_exists || !facts.pr_head) return hold('unknown_result', 'the pull request head or the stored verdict cannot be checked');
      if (typeof f.ci_sha !== 'string' || !SHA.test(f.ci_sha)) return hold('inconsistent', 'the commit CI passed on is not recorded');
      if (facts.pr_head !== f.ci_sha) return agHold(f) ?? { do: 'ci', reopen: true, reason: 'the PR head moved after CI passed: CI and verification again' };
      if (f.state === 'verified') return facts.verdict === 'pass' ? { do: 'merge' } : agHold(f) ?? { do: 'ci', reopen: true, reason: 'the stored verdict is absent or does not match: CI and verification again' };
      if (facts.verdict === 'pass') return { do: 'verified' };
      if (facts.verdict === 'fail') return fixOrBlock(f, run, 'verification');
      return verifyOrRefuse(f);
    }

    default: // queued, ci_failed, verify_failed, awaiting_human, blocked, skipped, merged: as from a fresh start
      return decide(f, null, run);
  }
}

// Returned actions are frozen (their arrays too): the caller cannot change a decision after the fact.
const frozen = (a) => { for (const v of Object.values(a)) if (Array.isArray(v)) Object.freeze(v); return Object.freeze(a); };
export const nextAction = (f, lastResult = null, run = {}) => frozen({ ...decide(f, lastResult, run) });
export const resumeAction = (f, facts, run = {}) => frozen({ ...resume(f, facts, run) });
