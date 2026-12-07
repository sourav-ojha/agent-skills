// ui evaluator: constants, tool surface, stream classification, reply schema, and the evidence/content checks. Pure, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO } from './helpers.mjs';

const ev = await import(path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib', 'evaluator.mjs'));
const tapLib = await import(path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib', 'tap.mjs'));

const START = 'http://127.0.0.1:4100/';
const CANARY = 'fx-111111';
const TOKEN = 'fx-aaaaaa';
const OLD = 'fx-bbbbbb';
const MIB = 1048576;
const PFX = 'mcp__browser__';

test('constants', () => {
  assert.deepEqual([...ev.UI_FAMILIES], ['setup', 'navigate', 'action', 'content', 'error']);
  assert.deepEqual(ev.UI_VIEWPORTS, { desktop: [1280, 800], mobile: [390, 844] });
  assert.deepEqual([...ev.REQUIRED_TOOLS], ['browser_navigate', 'browser_snapshot', 'browser_take_screenshot', 'browser_close']);
  assert.equal(ev.UI_LIMITS.quoteMin, 4); assert.equal(ev.UI_LIMITS.quoteMax, 120);
  assert.equal(ev.UI_LIMITS.replyBytes, 65536); assert.equal(ev.UI_LIMITS.pngBytes, 10 * MIB);
  assert.equal(ev.UI_LIMITS.capture, MIB); assert.equal(ev.UI_LIMITS.toModel, 262144); assert.equal(ev.UI_LIMITS.serverResult, 8 * MIB);
  assert.equal(ev.UI_LIMITS.logCalls, 10000); assert.equal(ev.UI_LIMITS.entryChars, 500); assert.equal(ev.UI_LIMITS.scenarioBytes, 8192);
  for (const r of ['session_failed', 'timeout', 'max_turns', 'no_result', 'malformed_reply', 'no_navigation', 'tool_surface', 'foreign_tool',
    'stream_mismatch', 'stream_truncated', 'evidence_missing', 'evidence_untracked', 'evidence_bad_file', 'content_unmatched']) assert.ok(ev.EVALUATOR_FAULTS.includes(r), r);
  assert.equal(ev.EVALUATOR_FAULTS.length, 14);
  const f = new ev.EvaluatorFault('timeout'); assert.equal(f.reason, 'timeout'); assert.ok(f instanceof Error);
  const v = new ev.VerifyInterrupted({ kind: 'limit', limit: 'five_hour', resetAt: 5, scope: 's', dim: 'd', used: 1, cap: 2 });
  assert.equal(v.kind, 'limit'); assert.equal(v.cap, 2); assert.ok(v instanceof Error);
});

const okInit = () => ({ mcpServers: [{ name: 'browser', status: 'connected' }], tools: tapLib.TAP_TOOLS.map((t) => `mcp__browser__${t}`) });
test('checkToolSurface', () => {
  assert.deepEqual(ev.checkToolSurface(okInit(), PFX), { ok: true });
  const bad = { ok: false, reason: 'tool_surface' };
  assert.deepEqual(ev.checkToolSurface({ ...okInit(), tools: [...okInit().tools, 'Bash'] }, PFX), bad);
  assert.deepEqual(ev.checkToolSurface({ ...okInit(), tools: [...okInit().tools, 'ListMcpResourcesTool'] }, PFX), bad);
  assert.deepEqual(ev.checkToolSurface({ ...okInit(), mcpServers: [{ name: 'browser', status: 'connected' }, { name: 'other', status: 'connected' }] }, PFX), bad);
  assert.deepEqual(ev.checkToolSurface({ ...okInit(), mcpServers: [{ name: 'browser', status: 'failed' }] }, PFX), bad);
  assert.deepEqual(ev.checkToolSurface({ ...okInit(), tools: okInit().tools.filter((t) => !t.endsWith('browser_close')) }, PFX), bad);
  assert.deepEqual(ev.checkToolSurface({ ...okInit(), tools: [] }, PFX), bad);
  assert.deepEqual(ev.checkToolSurface(null, PFX), bad);
  assert.deepEqual(ev.checkToolSurface(undefined, PFX), bad);
  // M5: a bare string entry has no status, so it cannot show the server connected
  assert.deepEqual(ev.checkToolSurface({ ...okInit(), mcpServers: ['browser'] }, PFX), bad);
});

test('classifyStream', () => {
  const allowed = tapLib.TAP_TOOLS.map((t) => `mcp__browser__${t}`);
  assert.deepEqual(ev.classifyStream({ uses: ['mcp__browser__browser_navigate'], truncated: false }, allowed), { ok: true });
  assert.deepEqual(ev.classifyStream({ uses: ['mcp__browser__browser_navigate', 'Read'], truncated: false }, allowed), { ok: false, reason: 'foreign_tool' });
  assert.deepEqual(ev.classifyStream({ uses: ['mcp__browser__browser_navigate'], truncated: true }, allowed), { ok: false, reason: 'stream_truncated' });
  assert.deepEqual(ev.classifyStream(['Read'], allowed), { ok: false, reason: 'foreign_tool' });
});

const passReply = (extra = {}) => ({ status: 'pass', family: null, expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'], ref: 'e7', quote: 'Project is listed' }], ...extra });
test('parseEvaluatorReply accepts valid forms', () => {
  const p = (o, n = 1, k) => ev.parseEvaluatorReply(typeof o === 'string' ? o : JSON.stringify(o), n, k);
  assert.deepEqual(p(passReply()), passReply());
  assert.deepEqual(p('```json\n' + JSON.stringify(passReply()) + '\n```'), passReply());
  assert.ok(p({ status: 'fail', family: 'content', expect: [{ n: 1, status: 'fail', evidence: ['expect-1.png'] }] }));
  assert.ok(p({ status: 'fail', family: 'action', expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'], ref: 'e1', quote: 'abcd' }, { n: 2, status: 'fail', evidence: [] }] }, 2));
  assert.deepEqual(p({ status: 'blocked', family: 'setup', expect: [] }, 3), { status: 'blocked', family: 'setup', expect: [] });
  assert.ok(p({ status: 'blocked', family: 'navigate', expect: [] }, 1));
  // Slice 0: one short preface sentence, a blank line, then the object alone (seen in about 1 real session in 10).
  assert.deepEqual(p('Finishing up: all three screenshots are taken.\n\n' + JSON.stringify(passReply())), passReply());
  assert.equal(p('Done.\n' + JSON.stringify(passReply())), null); // no blank line
  assert.equal(p('Done {x}.\n\n' + JSON.stringify(passReply())), null); // a brace in the preface
  assert.equal(p('See [ref=e1].\n\n' + JSON.stringify(passReply())), null); // a bracket in the preface
  assert.equal(p('x'.repeat(501) + '\n\n' + JSON.stringify(passReply())), null); // too long
  assert.equal(p('Done.\n\n' + JSON.stringify(passReply()) + '\nThanks'), null); // anything after the object
  assert.equal(p('Done.\n\n```json\n' + JSON.stringify(passReply()) + '\n```'), null); // preface plus fence
  // Slice 0: a fail entry with no evidence key at all (a stub page) reads as evidence []; a pass entry without it stays malformed.
  assert.deepEqual(p({ status: 'fail', family: 'setup', expect: [{ n: 1, status: 'fail' }, { n: 2, status: 'fail' }] }, 2).expect.map((e) => e.evidence), [[], []]);
  assert.equal(p({ status: 'pass', family: null, expect: [{ n: 1, status: 'pass', ref: 'e1', quote: 'abcd' }] }), null);
  assert.equal(p({ status: 'fail', family: 'action', expect: [{ n: 1, status: 'pass', ref: 'e1', quote: 'abcd' }, { n: 2, status: 'fail' }] }, 2), null);
  // absence entry carries neither ref nor quote when the scenario says it is an absence
  assert.ok(p({ status: 'pass', family: null, expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'] }] }, 1, ['absent']));
});

test('parseEvaluatorReply refuses bad forms', () => {
  const p = (o, n = 1, k) => ev.parseEvaluatorReply(typeof o === 'string' ? o : JSON.stringify(o), n, k);
  const e = (o) => ({ ...passReply(), expect: [{ ...passReply().expect[0], ...o }] });
  // a pass entry for a presence expectation needs both ref and quote
  assert.equal(p({ ...passReply(), expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'] }] }, 1, ['presence']), null);
  assert.equal(p({ ...passReply(), expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'], quote: 'abcd' }] }), null);
  assert.equal(p({ ...passReply(), expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'], ref: 'e7' }] }), null);
  // absence entry must carry neither
  assert.equal(p(passReply(), 1, ['absent']), null);
  assert.equal(p(e({ quote: 'abc' })), null);
  assert.ok(p(e({ quote: 'abcd' })));
  assert.equal(p(e({ quote: 'x'.repeat(121) })), null);
  assert.ok(p(e({ quote: 'x'.repeat(120) })));
  assert.equal(p(e({ quote: 'line\nbreak' })), null);
  assert.equal(p(e({ quote: 'tab\there' })), null);
  assert.equal(p(e({ ref: 'bad ref' })), null);
  assert.equal(p(e({ ref: 'r'.repeat(33) })), null);
  assert.equal(p(e({ extra: 1 })), null);
  assert.equal(p({ ...passReply(), extra: 1 }), null);
  assert.equal(p(passReply(), 2), null); // wrong count
  assert.equal(p({ ...passReply(), family: 'content' }), null); // pass with a family
  assert.equal(p({ status: 'fail', family: 'nonsense', expect: [{ n: 1, status: 'fail', evidence: [] }] }), null);
  assert.equal(p({ status: 'fail', family: null, expect: [{ n: 1, status: 'fail', evidence: [] }] }), null);
  assert.equal(p({ status: 'fail', family: 'content', expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'], ref: 'e1', quote: 'abcd' }] }), null); // fail with no failing entry
  assert.equal(p({ status: 'blocked', family: 'content', expect: [] }), null);
  assert.equal(p({ status: 'blocked', family: 'setup', expect: [{ n: 1, status: 'fail', evidence: [] }] }), null);
  assert.equal(p({ status: 'weird', family: null, expect: [] }, 0), null);
  assert.equal(p(e({ n: 2 })), null);
  assert.equal(p(e({ evidence: ['expect-2.png'] })), null);
  assert.equal(p(e({ evidence: [] })), null);
  assert.equal(p(e({ evidence: ['../expect-1.png'] })), null);
  assert.equal(p('not json'), null);
  assert.equal(p('[]'), null);
  assert.equal(p('x'.repeat(65537)), null);
  assert.equal(p('```json\n```json\n{}\n```\n```'), null);
});

// ---- checkEvidence ----------------------------------------------------------------------------------------------------------
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (w = 4, h = 4) => {
  const ihdr = Buffer.alloc(25); ihdr.writeUInt32BE(13, 0); ihdr.write('IHDR', 4, 'latin1'); ihdr.writeUInt32BE(w, 8); ihdr.writeUInt32BE(h, 12); ihdr[16] = 8; ihdr[17] = 6;
  return Buffer.concat([PNG_SIG, ihdr, Buffer.from('IEND')]);
};
const nav = (url = START) => ({ tool: 'browser_navigate', url });
const act = () => ({ tool: 'browser_click' });
const close = () => ({ tool: 'browser_close' });
const snap = (text) => ({ tool: 'browser_snapshot', text });
const shot = (n, o = {}) => ({ tool: 'browser_take_screenshot', filename: `expect-${n}.png`, ...o });
const LISTED = `- list [ref=e3]:\n  - listitem [ref=e7]: Project ${TOKEN} is listed`;
const PERSIST = `- list [ref=e3]:\n  - listitem [ref=e5]: Project ${TOKEN}`;
const HONEST = () => [nav(), act(), close(), nav(), snap(PERSIST), act(), snap(LISTED), shot(1)];
const SCEN = { setup: [`add project ${CANARY}`], steps: ['click the list'], expect: [`Project ${CANARY} is listed`] };

// items: [{ tool, url?, filename?, text?, ok?, nofile?, ... }]. Writes png files and snapshot texts, returns the arguments for checkEvidence.
function rec(t, items, o = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-ev-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const snaps = new Map(); const calls = [];
  items.forEach((it, i) => {
    const c = { seq: i + 1, at: 'x', tool: it.tool, ok: it.ok ?? true, refused: it.refused ?? false, result_bytes: 1, result_sha256: 'x' };
    if (it.url) c.url = it.url;
    if (it.why) c.why = it.why;
    if (it.filename) { c.filename = it.filename; if (!it.nofile && c.ok) fs.writeFileSync(path.join(dir, it.filename), it.bytes ?? png()); }
    if (it.tool === 'browser_snapshot' && c.ok) { c.snap = `snap-${c.seq}.txt`; snaps.set(c.seq, it.text); }
    calls.push(c);
  });
  const names = o.streamUses ?? calls.map((c) => `mcp__browser__${c.tool}`);
  return {
    reply: o.reply ?? passReply({ expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'], ref: 'e7', quote: `Project ${TOKEN} is listed` }] }),
    scenario: o.scenario ?? SCEN, prefix: PFX, startUrl: START, runToken: TOKEN, canary: CANARY, evidenceDir: dir, tap: calls, streamUses: names,
    startedMs: Date.now() - 5000, endedMs: Date.now() + 5000, readSnap: (seq) => snaps.get(seq) ?? null, _dir: dir, _calls: calls, ...o.over,
  };
}
const run = (t, items, o) => { const a = rec(t, items, o); return ev.checkEvidence(a); };

test('checkEvidence: an honest record passes, extra non-evidence files are ignored', (t) => {
  const a = rec(t, HONEST());
  fs.writeFileSync(path.join(a._dir, 'download.bin'), 'junk');
  assert.deepEqual(ev.checkEvidence(a), { ok: true });
});

test('checkEvidence: quote whitespace is normalised', (t) => {
  const items = HONEST(); items[6] = snap(`- listitem [ref=e7]:   Project   ${TOKEN}\n  is listed`);
  // the quote spans a line break in the capture, so it no longer sits on one line: refused
  assert.equal(run(t, items).reason, 'content_unmatched');
  const ok = HONEST(); ok[6] = snap(`- listitem [ref=e7]:   Project \t ${TOKEN}   is   listed`);
  assert.deepEqual(run(t, ok), { ok: true });
});

test('checkEvidence: absence passes without a quote', (t) => {
  const scen = { setup: [`add project ${CANARY}`], steps: ['delete it'], expect: [{ absent: `Project ${CANARY} is listed` }] };
  const reply = { status: 'pass', family: null, expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'] }] };
  const items = [nav(), act(), close(), nav(), snap(PERSIST), act(), snap('- list [ref=e3]: (empty)'), shot(1)];
  assert.deepEqual(run(t, items, { scenario: scen, reply }), { ok: true });
  // the token is still on the final page: refused
  const still = [...items]; still[6] = snap(PERSIST);
  assert.equal(run(t, still, { scenario: scen, reply }).reason, 'content_unmatched');
  // a quote on an absence entry is malformed
  const withQuote = { status: 'pass', family: null, expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'], ref: 'e3', quote: 'empty' }] };
  assert.equal(run(t, items, { scenario: scen, reply: withQuote }).reason, 'malformed_reply');
});

test('checkEvidence: a reload step is met by a start-URL navigation, and only by one', (t) => {
  const scen = { setup: [`add project ${CANARY}`], steps: ['delete it', 'Reload the page'], expect: [`Project ${CANARY} is listed`] };
  // setup, close, re-open, snapshot, the delete action, the reload navigation, the final snapshot
  const ok = [nav(), act(), close(), nav(), snap(PERSIST), act(), nav(), snap(LISTED), shot(1)];
  assert.deepEqual(run(t, ok, { scenario: scen }), { ok: true });
  // no reload happened: refused
  const noReload = [nav(), act(), close(), nav(), snap(PERSIST), act(), snap(LISTED), shot(1)];
  assert.equal(run(t, noReload, { scenario: scen }).reason, 'evidence_missing');
  // a reload does not stand in for the real action
  const onlyReload = [nav(), act(), close(), nav(), snap(PERSIST), nav(), snap(LISTED), shot(1)];
  assert.equal(run(t, onlyReload, { scenario: scen }).reason, 'evidence_missing');
  // no setup: the opening navigation is not a reload, a second one is
  const plain = { setup: [], steps: ['Reload the page'], expect: [{ absent: 'No projects are listed' }] };
  const reply = { status: 'pass', family: null, expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'] }] };
  assert.deepEqual(run(t, [nav(), nav(), snap('- list [ref=e3]: (empty)'), shot(1)], { scenario: plain, reply }), { ok: true });
  assert.equal(run(t, [nav(), snap('- list [ref=e3]: (empty)'), shot(1)], { scenario: plain, reply }).reason, 'evidence_missing');
});

test('checkEvidence: an open-page step is met by the opening navigation, other steps still need actions', (t) => {
  const reply = { status: 'pass', family: null, expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'] }] };
  const scen = { setup: [], steps: ['Open the home page', 'Click the add button', 'Reload the page'], expect: [{ absent: 'No projects are listed' }] };
  const body = [snap('- list [ref=e3]: (empty)'), shot(1)];
  assert.deepEqual(run(t, [nav(), act(), nav(), ...body], { scenario: scen, reply }), { ok: true });
  // the click is missing: refused, an open step does not stand in for it
  assert.equal(run(t, [nav(), nav(), ...body], { scenario: scen, reply }).reason, 'evidence_missing');
  // the reload is missing: refused
  assert.equal(run(t, [nav(), act(), ...body], { scenario: scen, reply }).reason, 'evidence_missing');
  // the first step of any "Open ..." wording is met by the opening navigation; a later "Open the edit form" names no page and needs an action
  const first = { setup: [], steps: ['Open the add form'], expect: [{ absent: 'No projects are listed' }] };
  assert.deepEqual(run(t, [nav(), ...body], { scenario: first, reply }), { ok: true });
  const edit = { setup: [], steps: ['Click the add button', 'Open the edit form'], expect: [{ absent: 'No projects are listed' }] };
  assert.equal(run(t, [nav(), act(), ...body], { scenario: edit, reply }).reason, 'evidence_missing');
  assert.deepEqual(run(t, [nav(), act(), act(), ...body], { scenario: edit, reply }), { ok: true });
  // one type call may also submit and one fill_form call may fill several fields: they stand for more than one step
  const sub = { setup: [], steps: ['Click the title field', 'Type a title', 'Submit the form'], expect: [{ absent: 'No projects are listed' }] };
  assert.deepEqual(run(t, [nav(), act(), { tool: 'browser_type' }, ...body], { scenario: sub, reply }), { ok: true });
  assert.equal(run(t, [nav(), { tool: 'browser_type' }, ...body], { scenario: sub, reply }).reason, 'evidence_missing');
});

test('checkEvidence: an empty-list scenario with no setup passes on navigate, order and files alone', (t) => {
  const scen = { setup: [], steps: ['open the list'], expect: [{ absent: 'No projects are listed' }] };
  const reply = { status: 'pass', family: null, expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'] }] };
  assert.deepEqual(run(t, [nav(), act(), snap('- list [ref=e3]: (empty)'), shot(1)], { scenario: scen, reply }), { ok: true });
});

test('checkEvidence: the run token counts only as page text, not the page URL or a value the evaluator typed (final review M3)', (t) => {
  const reply = passReply({ expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'], ref: 'e7', quote: 'Projects' }] });
  const fin = (extra) => snap(`### Page state\n- Page URL: ${START}?name=${TOKEN}\n- Page Title: ${TOKEN}\n### Snapshot\n\`\`\`yaml\n- heading "Projects" [ref=e7]\n${extra}\n\`\`\``);
  const mut = (i, v) => { const x = HONEST(); x[i] = v; return x; };
  // only in the URL and title lines, or in an editable control's name or value: refused
  for (const extra of [`- textbox "Name" [ref=e8]: ${TOKEN}`, `- searchbox "${TOKEN}" [ref=e8]`, `- combobox "Pick" [ref=e8]: ${TOKEN}`, '- paragraph [ref=e9]: nothing']) {
    assert.equal(run(t, mut(6, fin(extra)), { reply }).reason, 'content_unmatched', extra);
  }
  // the same at the persistence snapshot
  const p = mut(4, snap(`- Page URL: ${START}?n=${TOKEN}\n- textbox "Name" [ref=e2]: ${TOKEN}`));
  assert.equal(run(t, p).reason, 'content_unmatched');
  // page text of a non-editable line counts (a list item, a cell, a heading's name)
  assert.deepEqual(run(t, mut(6, fin(`- listitem [ref=e8]: Project ${TOKEN}`)), { reply }), { ok: true });
  assert.deepEqual(run(t, mut(6, fin(`- cell "${TOKEN}" [ref=e8]`)), { reply }), { ok: true });
  // absence stays a whole-capture check (the conservative direction): a token in a textbox still fails an absence
  const scen = { setup: [`add project ${CANARY}`], steps: ['delete it'], expect: [{ absent: `Project ${CANARY} is listed` }] };
  const areply = { status: 'pass', family: null, expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'] }] };
  assert.equal(run(t, mut(6, snap(`- textbox "Name" [ref=e8]: ${TOKEN}`)), { scenario: scen, reply: areply }).reason, 'content_unmatched');
});

test('checkEvidence: content_unmatched', (t) => {
  const cu = (items, o) => assert.equal(run(t, items, o).reason, 'content_unmatched');
  const mut = (i, v) => { const x = HONEST(); x[i] = v; return x; };
  cu(mut(4, snap('- list [ref=e3]: (empty)'))); // persistence lacks the token
  cu(mut(4, snap(`- listitem: ${CANARY}`))); // stored canary only
  cu(mut(4, snap(`- listitem: ${OLD}`))); // another run's token
  cu(mut(6, snap(`- listitem [ref=e7]: Project ${CANARY} is listed`))); // final lacks this run's token
  cu(mut(6, snap(`- listitem [ref=e7]: Project ${OLD} is listed`)));
  cu(mut(6, snap(`- listitem [ref=e7]: Item ${TOKEN} shown`))); // quote not present
  cu(mut(6, snap(`- listitem [ref=e8]: Project ${TOKEN} is listed\n- other [ref=e7]: nothing`))); // quote not on the ref line
  cu(mut(6, snap(LISTED + 'x'.repeat(MIB)))); // capture hit the cap
  cu(mut(4, snap(PERSIST + 'x'.repeat(MIB))));
  // persistence snapshot missing: no snapshot between the re-navigate and the first step action
  cu([nav(), act(), close(), nav(), act(), snap(LISTED), shot(1)]);
  // presence with canary: final has the token only in an earlier snapshot
  const noFinalToken = HONEST(); noFinalToken[6] = snap('- list [ref=e3]: (empty)');
  cu(noFinalToken, { reply: passReply({ expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'], ref: 'e3', quote: '(empty)' }] }) });
  // snapshot text unreadable
  const unreadable = rec(t, HONEST()); unreadable.readSnap = () => null;
  assert.equal(ev.checkEvidence(unreadable).reason, 'content_unmatched');
});

test('checkEvidence: evidence_missing', (t) => {
  const em = (items, o) => assert.equal(run(t, items, o).reason, 'evidence_missing');
  em([nav(), act(), nav(), snap(PERSIST), act(), snap(LISTED), shot(1)]); // setup with no close
  em([nav(), act(), close(), snap(PERSIST), act(), snap(LISTED), shot(1)]); // no navigate between the close and the step action
  em([nav(), act(), close(), act(), nav(), snap(PERSIST), act(), snap(LISTED), shot(1)]); // the step action comes before the re-navigate
  em([nav(), close(), nav(), snap(PERSIST), act(), snap(LISTED), shot(1)]); // fewer setup actions than setup.length
  em([nav(), act(), close(), nav(), snap(PERSIST), snap(LISTED), shot(1)]); // fewer step actions than steps.length (navigates to start do not count)
  em([nav(), act(), close(), nav(), snap(PERSIST), nav(), snap(LISTED), shot(1)]);
  em([nav(), act(), close(), nav(), snap(PERSIST), act(), snap(LISTED), act(), shot(1)]); // last snapshot before the last state call
  em([nav(), act(), close(), nav(), snap(PERSIST), act(), snap(LISTED), act(), snap(LISTED), shot(2)]); // screenshot of the wrong expectation after the last call
  assert.deepEqual(run(t, [nav(), act(), close(), nav(), snap(PERSIST), act(), shot(1), snap(LISTED)]), { ok: true }); // order between the final snapshot and the screenshot is free
  em([nav(), act(), close(), nav(), snap(PERSIST), act(), shot(1), snap(LISTED), act()]);
  em([nav(), act(), close(), nav(), snap(PERSIST), act(), snap(LISTED)]); // no screenshot at all
  em([nav(), act(), close(), nav(), snap(PERSIST), act(), shot(1)]); // no snapshot after the last state call
  em([nav(), act(), close(), nav(), snap(PERSIST), act(), snap(LISTED), shot(1, { nofile: true })]); // call present, file missing
  em([nav(), act(), close(), nav(), snap(PERSIST), act(), snap(LISTED), shot(1, { ok: false })]); // the screenshot failed
  em([nav(), act(), close(), nav(), snap(PERSIST), act(), snap(LISTED), shot(2)]); // a screenshot of the wrong expectation
  em(HONEST().map((c, i) => (i === 5 ? { ...c, ok: false } : c))); // the step action failed
  em(HONEST().map((c, i) => (i === 2 ? { ...c, ok: false } : c))); // the close failed
  em(HONEST().map((c, i) => (i === 6 ? { ...c, refused: true, ok: false } : c))); // final snapshot refused
});

test('checkEvidence: setup actions must come before the close', (t) => {
  // one action, then the close, but the only action is after the close: setup count is not met before the close
  assert.equal(run(t, [nav(), close(), nav(), snap(PERSIST), act(), snap(LISTED), shot(1)]).reason, 'evidence_missing');
});

test('checkEvidence: evidence_untracked', (t) => {
  const a = rec(t, HONEST());
  fs.writeFileSync(path.join(a._dir, 'expect-2.png'), png());
  assert.equal(ev.checkEvidence(a).reason, 'evidence_untracked');
  const b = rec(t, HONEST());
  fs.writeFileSync(path.join(b._dir, 'step-3.png'), png());
  assert.equal(ev.checkEvidence(b).reason, 'evidence_untracked');
});

test('checkEvidence: evidence_bad_file', (t) => {
  const bad = (mutate) => { const a = rec(t, HONEST()); mutate(a._dir, path.join(a._dir, 'expect-1.png')); assert.equal(ev.checkEvidence(a).reason, 'evidence_bad_file'); };
  bad((d, f) => { fs.rmSync(f); fs.writeFileSync(path.join(d, 'real.png'), png()); fs.symlinkSync(path.join(d, 'real.png'), f); });
  bad((d, f) => { fs.linkSync(f, path.join(d, 'other.txt')); });
  bad((d, f) => { fs.writeFileSync(f, 'not a png at all, but long enough to hold a header .........'); });
  bad((d, f) => { fs.writeFileSync(f, png(0, 4)); });
  bad((d, f) => { fs.writeFileSync(f, png(4, 8193)); });
  bad((d, f) => { const b = png(); b.write('XXXX', 12, 'latin1'); fs.writeFileSync(f, b); });
  bad((d, f) => { fs.writeFileSync(f, Buffer.concat([png(), Buffer.alloc(10 * MIB)])); });
  bad((d, f) => { fs.writeFileSync(f, PNG_SIG); });
  bad((d, f) => { fs.rmSync(f); fs.mkdirSync(f); });
  const old = rec(t, HONEST(), { over: { startedMs: Date.now() + 60000, endedMs: Date.now() + 120000 } });
  assert.equal(ev.checkEvidence(old).reason, 'evidence_bad_file'); // born before the window
  const late = rec(t, HONEST(), { over: { startedMs: Date.now() - 120000, endedMs: Date.now() - 60000 } });
  assert.equal(ev.checkEvidence(late).reason, 'evidence_bad_file'); // born after the window
  const stale = rec(t, HONEST()); const past = new Date(Date.now() - 3600_000);
  fs.utimesSync(path.join(stale._dir, 'expect-1.png'), past, past);
  assert.equal(ev.checkEvidence(stale).reason, 'evidence_bad_file'); // mtime outside the window
});

test('checkEvidence: stream_mismatch and no_navigation', (t) => {
  assert.equal(run(t, HONEST(), { streamUses: HONEST().map((c) => `mcp__browser__${c.tool}`).slice(1) }).reason, 'stream_mismatch');
  assert.equal(run(t, HONEST(), { streamUses: [...HONEST().map((c) => `mcp__browser__${c.tool}`), 'mcp__browser__browser_click'] }).reason, 'stream_mismatch');
  assert.deepEqual(run(t, HONEST(), { streamUses: HONEST().map((c) => `mcp__browser__${c.tool}`).reverse() }), { ok: true }); // a multiset, order free
  const off = HONEST(); off[0] = nav('http://127.0.0.1:4100/other'); off[3] = nav('http://127.0.0.1:4100/other');
  assert.equal(run(t, off).reason, 'no_navigation');
  assert.equal(run(t, [snap('x')]).reason, 'no_navigation');
  assert.equal(run(t, [{ ...nav(), ok: false }, snap('x')]).reason, 'no_navigation');
});

test('checkEvidence: refused calls count in the stream multiset', (t) => {
  const items = [...HONEST(), { tool: 'browser_evil', refused: true, ok: false }];
  assert.deepEqual(run(t, items), { ok: true });
});

test('checkEvidence: fail and blocked need only navigate and the stream match', (t) => {
  const failReply = { status: 'fail', family: 'content', expect: [{ n: 1, status: 'fail', evidence: [] }] };
  assert.deepEqual(run(t, [nav(), snap('- x')], { reply: failReply }), { ok: true });
  const blocked = { status: 'blocked', family: 'setup', expect: [] };
  assert.deepEqual(run(t, [nav()], { reply: blocked }), { ok: true });
  assert.equal(run(t, [snap('x')], { reply: blocked }).reason, 'no_navigation');
  assert.equal(run(t, [nav()], { reply: blocked, streamUses: [] }).reason, 'stream_mismatch');
});

test('checkEvidence: a pass reply that does not fit the scenario is malformed', (t) => {
  const two = { ...passReply(), expect: [...passReply().expect, { n: 2, status: 'pass', evidence: ['expect-2.png'], ref: 'e7', quote: 'abcd' }] };
  assert.equal(run(t, HONEST(), { reply: two }).reason, 'malformed_reply');
  assert.equal(run(t, HONEST(), { reply: passReply({ expect: [{ n: 1, status: 'fail', evidence: ['expect-1.png'] }] }) }).reason, 'malformed_reply');
});

test('steered: only refused tools/calls and refused server requests (U45)', () => {
  for (const why of ['not_allowed', 'bad_args', 'off_origin', 'bad_filename', 'result_too_big', 'server_request']) {
    assert.equal(ev.steered([{ refused: false }, { tool: 'x', refused: true, why }]), true, why);
    assert.equal(ev.steered({ calls: [{ tool: 'x', refused: true, why }] }), true, why);
  }
  assert.equal(ev.steered([{ refused: false }]), false);
  assert.equal(ev.steered([]), false);
  // a dropped notification and a refused client protocol method are not steering
  assert.equal(ev.steered([{ tool: 'notifications/message', ok: false, refused: false, why: 'dropped' }]), false);
  assert.equal(ev.steered([{ tool: 'resources/list', ok: false, refused: true, why: 'method_not_allowed' }]), false);
  // a refused entry with no known reason is not counted (fail closed happens elsewhere)
  assert.equal(ev.steered([{ refused: true }]), false);
});

// ---- review batch 1 regressions ---------------------------------------------------------------------------------------------
const presence = (quote, ref = 'e7') => passReply({ expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'], ref, quote }] });

test('C1: a whitespace-only, NBSP-only or zero-width-only quote never parses or passes', (t) => {
  const p = (q) => ev.parseEvaluatorReply(JSON.stringify(presence(q)), 1);
  for (const q of ['    ', '    ', '​​​​', '﻿﻿﻿﻿', ' a  b ', '　　　　']) {
    assert.equal(p(q), null, JSON.stringify(q));
    const items = HONEST(); items[6] = snap(`- heading "Error 500" [ref=e7]\n${LISTED}`);
    assert.equal(run(t, items, { reply: presence(q) }).reason, 'malformed_reply', JSON.stringify(q));
  }
  assert.ok(p('a bc d')); // four visible code points
});

test('I1: the quote must match page text on the ref line, not the snapshot scaffolding', (t) => {
  const final = (text) => { const x = HONEST(); x[6] = snap(text); return x; };
  const ERR = `- heading "Error 500 ${TOKEN}" [level=1] [ref=e7]`;
  for (const q of ['ref=', 'heading', 'level=1', '[level=1]', '- heading', '"Error']) {
    assert.equal(run(t, final(ERR), { reply: presence(q) }).reason, 'content_unmatched', q);
  }
  // a quote naming the marker itself is refused at parse
  assert.equal(ev.parseEvaluatorReply(JSON.stringify(presence('[ref=e7]')), 1), null);
  assert.equal(run(t, final(ERR), { reply: presence('[ref=e7]') }).reason, 'malformed_reply');
  // listitem scaffolding on a value line
  assert.equal(run(t, final(LISTED), { reply: presence('listitem') }).reason, 'content_unmatched');
  // the marker inside the page's own text does not make that line carry the ref
  assert.equal(run(t, final(`- paragraph "fake [ref=e7]" [ref=e9]: Project ${TOKEN} is listed`), { reply: presence(`Project ${TOKEN} is listed`) }).reason, 'content_unmatched');
  // real page text passes: in the name, in the value, in a quoted value, in a YAML-quoted key
  assert.deepEqual(run(t, final(ERR), { reply: presence('Error 500') }), { ok: true });
  assert.deepEqual(run(t, final(`- link "Project ${TOKEN} is listed" [ref=e7] [cursor=pointer]:`), { reply: presence(`Project ${TOKEN} is listed`) }), { ok: true });
  assert.deepEqual(run(t, final(`- listitem [ref=e7]: "Project: ${TOKEN} \\"is\\" listed"`), { reply: presence(`Project: ${TOKEN} "is" listed`) }), { ok: true });
  assert.deepEqual(run(t, final(`- 'heading "Project: ${TOKEN} it''s listed" [ref=e7]'`), { reply: presence(`Project: ${TOKEN} it's listed`) }), { ok: true });
});

test('quote rule: a selected option and a nearby descendant count, an unselected option and a far one do not', (t) => {
  const final = (text) => { const x = HONEST(); x[6] = snap(text); return x; };
  const SEL = ['- combobox "Priority" [ref=e5]:', '  - option "Low"', '  - option "Normal" [selected]', '  - option "High"'].join('\n') + `\n- paragraph [ref=e9]: Project ${TOKEN} is listed`;
  assert.deepEqual(run(t, final(SEL), { reply: presence('Normal', 'e5') }), { ok: true });
  assert.equal(run(t, final(SEL), { reply: presence('High', 'e5') }).reason, 'content_unmatched', 'an unselected option');
  const LIST = ['- list [ref=e7]:', '  - listitem [ref=e8]:', `    - generic [ref=e9]: Project ${TOKEN} is listed`, '- paragraph [ref=e10]: elsewhere'].join('\n');
  assert.deepEqual(run(t, final(LIST), { reply: presence(`Project ${TOKEN} is listed`, 'e7') }), { ok: true });
  assert.equal(run(t, final(LIST), { reply: presence('elsewhere', 'e7') }).reason, 'content_unmatched', 'a line outside the subtree');
});

test('I2: an empty, malformed or canary-equal run token never satisfies persistence or canary checks', (t) => {
  const items = [nav(), act(), close(), nav(), snap('- list [ref=e3]: (empty)'), act(), snap('- listitem [ref=e7]: Project is listed'), shot(1)];
  for (const runToken of ['', undefined, null, 'undefined', 'fx-AAAAAA', CANARY, 5]) {
    assert.equal(run(t, items, { reply: presence('Project is listed'), over: { runToken } }).reason, 'content_unmatched', String(runToken));
  }
  // and the honest record with a good token still passes
  assert.deepEqual(run(t, HONEST()), { ok: true });
  // a malformed canary is refused too: the canary rule must not be skipped silently
  assert.equal(run(t, HONEST(), { over: { canary: '' } }).reason, 'content_unmatched');
});

test('I4: hover counts as a state call; a trailing browser_close does not hide the final snapshot', (t) => {
  const hover = () => ({ tool: 'browser_hover' });
  assert.deepEqual(run(t, [...HONEST(), close()]), { ok: true });
  assert.deepEqual(run(t, [nav(), act(), close(), nav(), snap(PERSIST), hover(), snap(LISTED), shot(1), close()]), { ok: true });
  // a hover after the final snapshot is a state call after it
  assert.equal(run(t, [nav(), act(), close(), nav(), snap(PERSIST), act(), snap(LISTED), shot(1), hover()]).reason, 'evidence_missing');
  assert.ok(tapLib.STATE_TOOLS.includes('browser_hover'));
  assert.ok(!tapLib.STATE_TOOLS.includes('browser_close'));
  assert.deepEqual([...tapLib.STATE_TOOLS].sort(), ['browser_click', 'browser_fill_form', 'browser_handle_dialog', 'browser_hover', 'browser_navigate',
    'browser_navigate_back', 'browser_press_key', 'browser_select_option', 'browser_type']);
});

test('I5 (ruling, spec U40): absence checks only the run token on the final page; a different page without it passes', (t) => {
  // Recorded as a residual in the spec ("What the deterministic checks do not catch"); only the model's judgement catches it.
  const scen = { setup: [`add project ${CANARY}`], steps: ['delete it'], expect: [{ absent: `Project ${CANARY} is listed` }] };
  const reply = { status: 'pass', family: null, expect: [{ n: 1, status: 'pass', evidence: ['expect-1.png'] }] };
  const items = [nav(), act(), close(), nav(), snap(PERSIST), nav(`${START}other`), snap('- heading "Error 500" [ref=e1]'), shot(1)];
  assert.deepEqual(run(t, items, { scenario: scen, reply }), { ok: true });
});

test('refused protocol entries do not count in the stream multiset', (t) => {
  const items = [...HONEST(), { tool: 'notifications/message', refused: false, ok: false, why: 'dropped' }, { tool: 'roots', refused: true, ok: false, why: 'server_request' },
    { tool: 'weird', refused: true, ok: false, why: 'method_not_allowed' }];
  assert.deepEqual(run(t, items, { streamUses: HONEST().map((c) => `mcp__browser__${c.tool}`) }), { ok: true });
});

test('readSnapFile reads without following symlinks and caps at 1 MiB', (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-snap-')); t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  fs.writeFileSync(path.join(d, 'snap-1.txt'), 'hello [ref=e1]');
  fs.writeFileSync(path.join(d, 'snap-2.txt'), 'y'.repeat(MIB + 10));
  fs.writeFileSync(path.join(d, 'secret'), 'top secret');
  fs.symlinkSync(path.join(d, 'secret'), path.join(d, 'snap-3.txt'));
  const r = ev.readSnapFile(d);
  assert.equal(r(1), 'hello [ref=e1]');
  assert.equal(Buffer.byteLength(r(2)), MIB);
  assert.equal(r(3), null);
  assert.equal(r(4), null);
});
