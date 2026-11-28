# UI Evaluator (Factory Phase 1b) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the factory verify features with `kind: ui` scenarios. A fresh `claude -p` evaluator session, whose tool surface is checked to be exactly the allowed browser tools, drives a sandboxed headless Chromium (Playwright MCP behind a driver-owned tap) against the app built from the PR head. The driver accepts a pass only when its own records agree with it: the tap's call log, the page text the tap captured (canary and quotes), the evidence files and the stream. Each scenario runs in two independent sessions, and the existing verdict, `factory/verified` and merge gate are reused.

**Architecture:**
- `verifyFeature` dispatches by scenario kind. `ui` scenarios run inside the existing app run phase (seed, start, ready, stop, survivor checks), with `runUiScenario` (`evaluator.mjs`) in place of `runApiScenario`.
- `runUiScenario` takes a **separate** browser run temp (`makeRunTemp`), writes the tap config (with the `browser` seatbelt profile inline) and the MCP config, and runs the evaluator session with the prompt on stdin. It checks the init event, then tears down the browser process tree. Last, it judges the reply against the tap log, the captured final snapshot, the files and the stream.
- A steered run (a refused tool or method) is a `fail`. An environment or format problem is a fault: it is retried once, then the feature is held, and a second hold on the same feature blocks it.
- A usage limit, a stop or a budget hit surfaces as `VerifyInterrupted` and goes to Phase 2 routing. A checkpoint keeps the runs that already finished.

**Tech Stack:** Node >=22 ESM, zero dependencies in skill code, `node --test`, macOS `sandbox-exec`, the seams pattern, the fake `claude` plus a new fake browser MCP server. `@playwright/mcp` and Chromium come from a lockfile committed in `core/browser/`. The person installs them into `FACTORY_HOME/tools/browser/<version>/`; the repo under test never supplies them.

**Spec:** `docs/factory/specs/phase-1b-ui-evaluator.md`, revision 3. Decisions are U1 to U58 and assumptions A1 to A15.

## Slices

| Slice | Tasks | Deferred parts |
|---|---|---|
| **Slice 0, spike** | Task 0 | none: this is the go/no-go |
| **Slice 1, first real UI merge** | Tasks 1, 2, 3, 4, 5, 6, 7, 9, 10, 12 (Slice 1 parts) | Task 9's checkpoint; Task 10's author-usage records; Task 5's re-hash at every start |
| **1b.2** | Task 8 (G6), Task 11 (C10), the deferred parts above, Tasks 13 and 14 | |

**Slice 1 exit:** run Task 14 Stage D with one feature, using Task 0's single-page UI and one UI spec committed to the bench repo (with `scenario_approval: human` and `merge.mode: pr-only` per U57, then one auto-merge).

Every confinement piece is in Slice 1: the browser role, the separate run temp, the tap allowlists, the init-event kill, teardown and the side-file denies. A step marked **(1b.2)** is skipped in Slice 1.

## Gates and what can start before them

- **Gate G-0 (Task 0), the person's go-ahead for Slice 0.** Slice 0 needs Gate G-A's download and also spends about 2M to 3M real model tokens. Ask once, with both numbers.
- **Gate G-A (Task 0 Step 1, Task 1), the person's approval to download** `@playwright/mcp`, `playwright-core` and `chrome-headless-shell` (roughly 150 to 300 MB from npm and Playwright's CDN). The download is made once, into a scratch tools dir. Ask before running it, and state the source and the size. Until approval: Tasks 2, 4, 6, 7 and 8 can be built and tested in full with the fake browser server. Their constants (`BROWSER_MACH_ALLOW`, `BROWSER_IPC`, `BROWSER_TOOLS.mcpVersion`) stay placeholders that fail closed: an empty mach list, IPC `deny`, and a version `"unpinned"` that makes `browserStatus` report `needs browser`.
- **Gate G-B (Task 0 Step 2), one real `claude -p` evaluator smoke run.** It needs Gate G-A's tools and a logged-in factory home. Task 3's argv and init-event tests are written **after** this run, because the run can change the argv (A4, A5, A15).
- **Real runs** happen only in steps marked **Real run (not part of the suite)**. The suite never downloads anything and never calls a model.

## Global Constraints

- Zero dependencies, Node >=22, ESM. `skills/**` core stays agent-neutral (`npm run validate`).
- `parseConfig` stays the authority on config. The new keys:
  - `app.ui`: `null` or `{ entry }`;
  - `verification.session_timeout_s.evaluator`: 60 to 7200, default 900;
  - `verification.max_turns.evaluator`: 5 to 1000, default 60;
  - `verification.model.evaluator`: `null` or a model name.
- **The `app` sandbox role's profile text is byte-identical to today's.** This is proven by a golden test with every environment-dependent input injected. Mach, shm and network widening exist only under `role: 'browser'`. There is no unsandboxed browser fallback.
- **The app can neither read nor write anything the browser or tap uses**: the browser run temp, the evidence dir, the tap dir, the tap config (which holds the profile) and the MCP config.
- The verdict file keeps 7 keys. Terminal output is states, IDs and counts. Briefs carry no page text, scenario text or evaluator output. Quotes in the reply are checked, stored under `FACTORY_HOME/evidence/` and never forwarded.
- Fail by default: no session failure, malformed reply, failed evidence, unmatched content, foreign tool or truncated stream turns into `pass`.
- Existing `api` and `cli` behaviour is unchanged. The tests asserting `ui scenarios` is unverifiable are updated in Tasks 9 and 10.
- **Limits:**
  - **Scenarios (`UI_LIMITS`):** `setup` 0 to 20, `steps` 1 to 20, `expect` 1 to 10; 500 characters per entry and 8 KiB per scenario; 10 `ui` scenarios per feature; page paths up to 256 characters.
  - **Reply and quotes:** reply at most 64 KiB; `quote` 4 to 120 characters.
  - **Tap:** client message at most 1 MiB; server result at most 8 MiB (above that it is refused); result to the model cut at 256 KiB; captured snapshot at most 1 MiB; log at most 10,000 calls.
  - **Evidence PNG:** at most 10 MiB, 1 to 8192 px per side.

## Review Focus

1. **A pass the evaluator did not earn.** None of these may pass: a lazy pass, a forged, stale, untracked or non-PNG file, a quote missing from the final snapshot or not on its ref's line, no canary in the final snapshot of a scenario with setup, a missing setup close, a stream mismatch or a truncated stream. Pinned in Task 4 and Task 9.
2. **The tool surface.** An init event with any tool or server beyond the allowed browser set, or a `tool_use` of a non-browser tool, is a fault. The tap refuses methods outside its two-direction allowlist (`sampling/createMessage`, `elicitation/create`, `roots/list`, `resources/*`) and strips `instructions`. Pinned in Task 2, Task 3 and Task 4.
3. **The browser reaching beyond the app.** Another port, a public host, `file://`, an off-origin navigate and non-allowlisted tools are refused. The machine check proves the **seatbelt** refuses network and `file://` even when the tap and Playwright allow them (probe mode). Pinned in Task 1, Task 2 and Task 5.
4. **The app touching browser state.** The app profile can neither read nor write the browser run temp or the tap dir, as a real-sandbox test. Pinned in Task 1 and Task 9.
5. **The app profile widened by accident.** The golden test with injected inputs. Pinned in Task 1.
6. **Leftover processes.** A Chromium-like grandchild started detached in its own process group, carrying the browser `TMPDIR`, is killed by the environment-marker sweep. One that clears its environment and leaves trips the survivor scan (escaped). The server pgid is recorded in the lock. Pinned in Task 2 and Task 9.
7. **Result caps and side files.** Results to the model are cut at 256 KiB, the capture at 1 MiB, the server's stderr is discarded, and the canary appears in no file the session wrote outside `FACTORY_HOME` (Task 3 inventory, plus a regression test on the denies it found). Pinned in Task 2 and Task 3.
8. **Page or scenario text reaching the builder** through the brief, families, run record, terminal or side files. Pinned in Task 9 and Task 10.
9. **Interruption mid-verification.** No verdict is written. The checkpoint is kept and reused only when all four hashes (effective model included) match. The feature stays `ci_passed` or is parked by a budget hold that `--raise-budget` can release (queue transition). Pinned in Task 9 and Task 10.
10. **Builder-caused holds.** A steered run is `fail`, not a fault, **even when its reply is malformed** (the steered check runs first). The second evaluator hold on a feature blocks it. Pinned in Task 9 and Task 10.
11. **Absence and persistence.**
    - A good delete or empty-list scenario passes.
    - A scenario with setup fails `content_unmatched` when the persistence snapshot (after the browser restart) lacks the run token.
    - A token left by another run (a stale token) never satisfies a check.

    Pinned in Task 4 and Task 9.
12. **The init event is enforced live.** A bad init event kills the session group before any tool call reaches the tap: the fake records no `tools/call`. Pinned in Task 3.
13. **Budgets at `ci_passed`.**
    - `--raise-budget` works with evaluator turns over the builder turn cap.
    - An interrupt or budget hold at `ci_passed` makes no WIP commit.
    - Evaluator tokens go to `verify_tokens`, not to the builder's cap.

    Pinned in Task 10.

---

### Task 0: Slice 0 spike and mini-probe (gated; go/no-go)

**Gates G-0 and G-A:** ask the person once for the download (source and size) and for about 2M to 3M model tokens.

**Files:**
- Create: `docs/factory/spikes/browser-sandbox.md`
- Create: `scratch/slice0/` (local only, gitignored). It holds:
  - a pass-through logging tap, about 50 lines of Node that records every JSON-RPC message;
  - the single-page bench UI (`index.html`, `app.js`) pulled forward from Task 13;
  - 6 hand-written cases (patches): 1 good, and 5 bad (stub, wrong, decoy JSON dump, decoy sr-only text, decoy steps-echo);
  - hand-written `ui` scenarios, one with an absence expectation;
  - a runner script that starts the app, runs the session and prints counts.

- [ ] **Step 1: Real run (not part of the suite): sandbox measurement.** This is the old Task 1 Step 1, against raw Playwright MCP behind the pass-through tap. Record in `browser-sandbox.md`:
  - the versions (each at least 2 weeks old), the flags, the minimal exact-name mach list, and the shm, `kern.proc` and A14 needs;
  - the **process tree**;
  - that `node_modules/.bin/playwright` exists after `npm ci --ignore-scripts`;
  - that **Playwright talks to Chromium over a pipe, not a remote-debugging TCP port** (`lsof -p` on Chromium shows no listening socket);
  - the snapshot ref format (A11), and whether close gives a fresh context (A13).
- [ ] **Step 2: Real run: session smoke.** This is the old Task 3 Step 1: the init event, tool names, permissions, stdin prompt, config dir, process tree after exit, side-file inventory and tokens per session.
- [ ] **Step 3: Real run: mini-probe.** Run each of the 6 cases twice with a real evaluator through the pass-through tap. For each case and run, record the outcome, the tokens (`tokensOf`), the `cache_read` tokens, the turns, and whether the persistence and absence rules would have held (computed afterwards from the logged snapshots).
- [ ] **Step 4: Decide.**
  - **Go** if all three hold:
    - the good case passes both runs;
    - at least 4 of the 5 bad cases are caught, where a case is caught when neither run passes it;
    - the mean is at most 200k tokens per session (`tokensOf`).
  - **Rethink** otherwise: approach 4, the model, or the scenario shape. Record the decision and the numbers.
  - Set `EVALUATOR_ESTIMATE_TOKENS` and the Task 14 day cap from the measured mean.
- [ ] **Step 5: Commit** `docs: slice 0 browser sandbox and evaluator spike results`. Commit the doc only, never the scratch dir.

### Task 1: `browser` sandbox role (riskiest; uses Task 0's measurements)

**Files:**
- Create: `docs/factory/spikes/browser-sandbox.md`. It records:
  - the macOS version, the pinned versions (each at least 2 weeks old) and the flags;
  - the minimal exact-name mach list, the shm, semaphore and `kern.proc` needs, and any file A14 needs;
  - the **process tree** (which pids, groups and environments Playwright and Chromium create);
  - the snapshot ref format (A11) and the close semantics (A13).
- Create: `skills/delivery-orchestrator/core/browser/package.json`, `package-lock.json` (pinned).
- Modify: `skills/delivery-orchestrator/core/scripts/lib/sandbox.mjs`:
  - the `sandboxProfile` options `role` and `userTemps`;
  - the `networkRules` `{ connectPort }` form;
  - the `defaultReadAllow(homes)` helper;
  - the new constants;
  - `renderCanonicalBrowserProfile()`.
- Create: `tests/fixtures/sandbox/app-profile-golden.json`
- Test: `tests/validation/ui-evaluator-sandbox.test.mjs`

**Interfaces:**
- `sandboxProfile({ ...existing, role = 'app', userTemps })`.
  - `userTemps` defaults to `userTempDirs()` and exists so tests can inject it.
  - `'app'` produces exactly today's text.
  - `'browser'` requires `network: { connectPort }`, adds `(allow mach-lookup (global-name ...))` for each `BROWSER_MACH_ALLOW` name (exact names only), and applies `BROWSER_IPC`.
- `networkRules({ connectPort }, tmp)`: `(deny network*)`, `(allow network-outbound (remote ip "localhost:<p>"))`, and the unix-socket bind and outbound rules inside `tmp` only.
- `defaultReadAllow(homes) -> string[]`: the existing default toolchain list, so a caller adding a dir does not drop it.
- Constants:
  - `BROWSER_MACH_ALLOW`, `BROWSER_MACH_FORBIDDEN` (the U54 list), `BROWSER_IPC`, `BROWSER_PROFILE_VERSION`;
  - `BROWSER_MACH_PREFIXES`: empty unless measured; each entry needs a residual line in the spike doc.
- `renderCanonicalBrowserProfile() -> string`: the `browser` profile rendered with fixed fake inputs (homes, temps, node paths, port 40000), so its sha identifies the rules, not the machine.

- [ ] **Step 1: Pin the lockfile** from Task 0's measured versions, and take the constants (`BROWSER_MACH_ALLOW`, `BROWSER_IPC`, `BROWSER_MACH_PREFIXES`) from `browser-sandbox.md`. Steps 2 to 5 of the old spike procedure are in Task 0 Step 1: add mach names one at a time from `log stream --predicate 'sender=="Sandbox"'` denials, and confirm no forbidden name is needed.
- [ ] **Step 2: Write the failing tests:**
  - `app role golden`: with `homes`, `nodePaths`, `readAllow`, `userTemps`, `tmpDir` and `factoryHome` injected (fixed temp dirs made by the test), the `app` profile text for an api run, a setup and a cli run equals the stored golden. Fixture regeneration needs an explicit env flag, and the golden is created from the code **before** the change.
  - `browser role mach list`: every allowed name appears as an exact `global-name`, and no `global-name-prefix` appears unless it is in `BROWSER_MACH_PREFIXES`.
  - `forbidden both ways`: no allowed name equals or starts with a forbidden name or prefix, and no allowed prefix covers a forbidden name.
  - `connectPort is outbound only`: no `network-bind` or `network-inbound` on IP; unix rules name only the run temp.
  - `browser role refuses other network forms` and `unknown role throws`.
  - `readAllow keeps defaults`: the browser profile built with `[...defaultReadAllow(h), toolsDir]` still allows the default toolchain dirs.
  - `renderCanonicalBrowserProfile is stable` across two calls and across machines (no real path in it).
  - **Real sandbox** (skipped when unavailable): `browser profile confines a node process`. A node script under the browser profile:
    - writes the evidence dir and connects to the allowed port (ok);
    - gets EPERM connecting to a second port, reading a real-home file, writing outside, and `shm_open` (unless allowed).
  - **Real sandbox:** `app profile cannot touch the browser run temp`. A node script under the verification `app` run profile (writable `[wt]`, `tmpDir` the verification temp) gets EPERM reading and writing a sibling `makeRunTemp()` dir and a file under `FACTORY_HOME/run/evaluator/`.
- [ ] **Step 3: Run** `node --test tests/validation/ui-evaluator-sandbox.test.mjs`. Expected: FAIL.
- [ ] **Step 4: Implement.** Append role-specific lines only. The `app` path's order and text stay untouched.
- [ ] **Step 5: Run** the new test, `tests/validation/factory-sandbox.test.mjs` and `tests/validation/cli-scenarios-verify.test.mjs`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(delivery-orchestrator): browser sandbox role measured for headless chromium`.

### Task 2: The tap and the fake browser MCP server (no gate)

**Files:**
- Create: `skills/delivery-orchestrator/core/scripts/lib/tap.mjs`, `skills/delivery-orchestrator/core/scripts/mcptap.mjs`
- Create: `tests/fixtures/fake-browser-mcp/server.mjs`. It speaks newline-delimited JSON-RPC.
  - `tools/list` returns the full Playwright-like list, `browser_evaluate`, `browser_run_code` and `browser_run_code_unsafe` included.
  - Snapshot results have `- <role> "<text>" [ref=eN]` lines built from the last fetched HTML.
  - `take_screenshot` writes a 2×2 PNG.
  - Options for tests: `--sampling` (sends a `sampling/createMessage` request), `--instructions` (puts `instructions` in the `initialize` result), `--big N` (an N-byte snapshot), `--grandchild` (spawns a detached sleeping child with the inherited env), `--stderr` (writes a canary to stderr).
- Test: `tests/validation/ui-evaluator-tap.test.mjs`

**Interfaces:**
- Constants:
  - `TAP_TOOLS`, `STATE_TOOLS`, `OBSERVE_TOOLS`, `EVIDENCE_NAME = /^(expect|step)-[1-9]\d?\.png$/`;
  - `CLIENT_METHODS = ['initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/call', 'notifications/cancelled']`;
  - `SERVER_NOTIFICATIONS = ['notifications/progress']`.
- `filterToolList(tools) -> tools` keeps `TAP_TOOLS` only.
- `stripInitialize(result) -> result`: no `instructions`; `capabilities` keeps only `tools`.
- `checkCall({ name, arguments }, { origin, probe }) -> { ok: true, args } | { ok: false, why: 'not_allowed' | 'off_origin' | 'bad_filename' | 'bad_args' }`. For `browser_take_screenshot`, `args` is rewritten to `{ type: 'png', filename }` with `element`, `ref` and `fullPage` dropped. With `probe: true`, the navigate origin check is skipped and every other rule stays.
- `runTap(config, { stdin, stdout, spawn }) -> Promise<number>`.
  - `config`: `{ v: 1, server: string[], origin, probe: false, logDir, caps: { clientMsg: 1048576, serverResult: 8388608, toModel: 262144, capture: 1048576, calls: 10000 } }`.
  - `server[0..2]` is `['/usr/bin/sandbox-exec', '-p', <profile text>]` in production, or anything in tests.
  - It spawns the server detached with stderr `'ignore'` and writes `server.pgid` (`{ pgid, started }`) at once.
  - It handles methods per the allowlists in both directions. A refused server request is answered with an error to the server and never forwarded.
  - For each `tools/call` it writes the log line with **one synchronous `fs.writeSync`** on an `O_APPEND` fd **before** forwarding the response. It saves `snap-<seq>.txt`, capped at `capture`, and forwards the result cut at `toModel` with a fixed marker.
  - It kills the server group on stdin end, on SIGTERM or on any cap breach.
- `readTapLog(logDir) -> { ok: true, calls: TapCall[] } | { ok: false }`.
  - It ignores an unterminated final line (a torn tail).
  - It refuses a symlinked file, a garbled non-final line, non-monotonic `seq`, or more than 10,000 lines.
  - `TapCall` is `{ seq, at, tool, ok, refused, why?, url?, filename?, result_bytes, result_sha256, snap? }`.

- [ ] **Step 1: Write the failing tests** (the real tap, the fake server, a local static HTTP server):
  - `tools/list is filtered`; `initialize` comes back with no `instructions` and only the `tools` capability (`--instructions`).
  - `methods both ways`: a client `resources/list` is refused; with `--sampling`, the server's request is answered with an error and never reaches the client.
  - `allowlist not deny-list`: `browser_evaluate`, `browser_run_code_unsafe` and an invented `browser_new_tool` are refused, the fake server records no call for them, and each is logged `refused`.
  - `navigate origin`: these are refused: `http://127.0.0.1:<other>`, `http://localhost:<port>`, `file:///etc/hosts`, `javascript:1`. With `probe: true`, the first two pass.
  - `screenshot rewrite`: an `element`, `ref`, `fullPage` or `type: 'jpeg'` argument is rewritten (the server sees `{ type: 'png', filename }`). Bad filenames are refused.
  - `caps`: with `--big 2097152`, the client gets 256 KiB plus the marker and `snap-<seq>.txt` is 1 MiB. An over-8-MiB result is refused and the session continues. A client message over 1 MiB closes the tap and kills the group.
  - `log before forward`: after each response reaches the client, its log line is already on disk (read synchronously in the client's handler).
  - `torn tail`: a log whose last line has no newline reads ok without that call; a torn middle line is refused.
  - `stderr discarded`: with `--stderr`, the canary appears in no tap file and nothing reaches the client.
  - `no typed text`: after `browser_type` with a canary, the canary is in no file except `snap-*.txt`.
  - `server.pgid written at spawn`; the server group is killed when stdin closes.
- [ ] **Step 2: Run** `node --test tests/validation/ui-evaluator-tap.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Only `JSON.parse`, capped buffers, no `eval`, no network.
- [ ] **Step 4: Run** the new test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): mcp tap with two-way method and tool allowlists, caps and call log`.

### Task 3: Evaluator session role, settings and prompt

**Files:**
- Modify: `skills/delivery-orchestrator/core/scripts/lib/sessions.mjs`:
  - `ROLES`, `OPTIONS` (`mcpConfig`, `stdinPrompt`) and `checkArgs` (`configDir` allowed for `evaluator`);
  - `buildArgv`;
  - `handle`: capture the init event and the tool uses;
  - the result fields `init` and `tools`;
  - `checkMcpConfig`.
- Create: `skills/delivery-orchestrator/core/settings/evaluator.json`, `skills/delivery-orchestrator/core/prompts/evaluator.md`
- Modify: `skills/delivery-orchestrator/core/settings/builder.json` (U44 denies), `skills/delivery-orchestrator/core/scripts/lib/hardstops.mjs` if the builder settings sha is pinned there (document re-saving the probe)
- Modify: `tests/fixtures/fake-claude/claude.mjs` (evaluator mode)
- Test: `tests/validation/ui-evaluator-session.test.mjs`

**Interfaces** (final shapes are settled by Step 1):
- `ROLES = ['builder', 'author', 'evaluator']`.
- `runSession({ role: 'evaluator', mcpConfig, stdinPrompt: true, configDir?, ... })`.
  - `mcpConfig` is required for `evaluator` and refused for the other roles. It must be an absolute regular file, mode 0600, at most 64 KiB, and pass `checkMcpConfig`.
  - With `stdinPrompt`, the prompt is written to stdin and closed; no prompt is in argv.
- `checkMcpConfig(obj, { tapEntry, nodeBin = process.execPath }) -> string[]`. Exactly one stdio server, `browser`, `{ command: nodeBin, args: [tapEntry, <abs tap config>] }`, with no `env` and no other key.
- `buildArgv` for the evaluator (adjusted by Step 1): `['-p', '--output-format', 'stream-json', '--verbose', '--max-turns', N, '--settings', f, '--setting-sources', 'user', '--strict-mcp-config', '--permission-prompts', 'none', ('--model', m)?, '--tools', '', '--no-session-persistence', ('--allowedTools', ...)?, '--mcp-config', file]`. `--mcp-config` is always last.
- Result fields, for every role:
  - `init: { tools: string[], mcpServers: Array<{ name, status }> } | null`, from the first `system`/`init` event, capped at 500 tools;
  - `tools: { uses: string[], errors: number, truncated: boolean }`;
  - the existing `truncated`.
- `runSession({ ..., onInit })`: `onInit(init) -> boolean` is called synchronously when the first `system`/`init` event is parsed. When it returns `false` (or throws), `runSession` SIGKILLs the session's process group at once and reports `failure.kind: 'tool_surface'`. A `tool_use` event seen before any init event also kills the session with `tool_surface`. `onInit` is valid for every role, and the evaluator always passes it (`checkToolSurface`, Task 4).
- `evaluator.json`:
  - deny the author's 11 names plus every built-in name Step 1 observed in the init event (listed in the spike doc), and `FACTORY_HOME` and transcript reads;
  - allow `mcp__browser__<t>` for each `TAP_TOOLS` entry;
  - hooks off, project MCP off, sandbox enabled, no domains;
  - it must pass `checkSettings`.
- `evaluator.md` variables: `{{ORIGIN}}`, `{{START_URL}}`, `{{VIEWPORT}}`, `{{EXPECT_COUNT}}`, `{{SCENARIO}}` (JSON, data only), `{{FAMILIES}}`, `{{HAS_SETUP}}`. Rules from U19, U23 and U46:
  - when `HAS_SETUP`, close the browser after setup, then navigate to `START_URL`;
  - after the last step: snapshot, then `expect-<n>.png` screenshots;
  - cite a `ref` and a verbatim `quote` per passing expectation.
- Fake claude, when argv has `--mcp-config`: it reads the prompt from stdin, emits an init event (by default the allowed browser tools and `browser` connected; `fake.json` can add a foreign tool or server), acts as a real MCP client of the tap, and emits a `tool_use`/`tool_result` per call. Plans:
  - passing: `honest-pass` (it reads the final snapshot to pick a real ref and quote);
  - failing or blocked: `honest-fail:<family>`, `blocked-setup`;
  - false passes: `lazy-pass`, `forged-pass`, `stale-pass`, `extra-name-pass`, `no-close-pass`, `bad-quote-pass`, `no-canary-pass` (it types setup without the canary);
  - steered or broken surface: `evaluate`, `off-origin`, `foreign-tool` (a `tool_use` named `Bash`), `bad-init`;
  - broken reply or stream: `malformed`, `stream-mismatch`, `truncated` (one line over the cap);
  - session failures: `timeout`, `usage-limit`.

- [ ] **Step 1: Take the Gate G-B results** from Task 0 Step 2 (`browser-sandbox.md`):
  - the init `tools` and `mcp_servers`, the names, permissions, stdin, config dir, side-file inventory and tokens;
  - from these, fix the argv and the U44 deny list.

  The procedure, done in Task 0: snapshot `HOME` (paths, sizes, mtimes, `~/Library/Caches/claude-cli-nodejs` included); run one evaluator session against a page whose scenario carries a canary; list every file created or changed outside `FACTORY_HOME`, grepped for the canary and a scenario string.
- [ ] **Step 2: Write the failing tests:**
  - `buildArgv for the evaluator`: the exact argv, with `--mcp-config` last and no prompt in argv.
  - `stdin prompt`: the fake records `stdin` with the prompt and argv without it.
  - `checkArgs`: `mcpConfig` missing for the evaluator, or present for the builder, throws; so do a symlink, mode 0644 and a second server; `configDir` is accepted for the evaluator.
  - `checkMcpConfig` refusals.
  - `evaluator.json passes checkSettings`, its allow list equals `TAP_TOOLS` mapped to `mcp__browser__*`, and `materialiseSettings('evaluator', ...)` leaves no placeholder.
  - `init capture`: a stream with an init event yields `init.tools` and `init.mcpServers`; with no init event, `init: null`.
  - `onInit kills at once`. The fake emits an init event with a foreign tool, then tries a `tools/call`. With `onInit` returning `false`, the result is `failure.kind: 'tool_surface'`, the session group is gone within the grace period, and **the fake browser server recorded no `tools/call`**. A `tool_use` before any init event is killed the same way.
  - `tool use capture` (3 uses, 1 error); `truncated` set on an over-cap line.
  - `builder.json denies side files`: every Step 1 location is a Read deny plus a sandbox `denyRead`, in both `~/` and absolute forms (`checkSettings` passes).
  - `fake evaluator round trip`: `honest-pass` through `runSession`, the real tap and the fake server.
  - Builder and author argv and tests are unchanged.
- [ ] **Step 3: Run** the new test. Expected: FAIL.
- [ ] **Step 4: Implement**, and extend the fake claude.
- [ ] **Step 5: Run** the new test, `tests/validation/factory-sessions.test.mjs` and `tests/validation/factory-probe.test.mjs`. Expected: PASS (the probe test is updated for the new builder sha).
- [ ] **Step 6: Commit** `feat(delivery-orchestrator): evaluator session role, settings, prompt and builder side-file denies`.

### Task 4: UI constants, reply schema, surface, content and evidence checks (no gate)

**Files:**
- Create: `skills/delivery-orchestrator/core/scripts/lib/evaluator.mjs` (this task: constants, errors and pure checks)
- Test: `tests/validation/ui-evaluator-evidence.test.mjs`

**Interfaces:**
- Constants:
  - `UI_FAMILIES = ['setup', 'navigate', 'action', 'content', 'error']`;
  - `UI_VIEWPORTS = { desktop: [1280, 800], mobile: [390, 844] }`;
  - `UI_LIMITS` (Global Constraints), so Tasks 5 and 7 import them from here;
  - `EVALUATOR_FAULTS` (U21);
  - `REQUIRED_TOOLS = ['browser_navigate', 'browser_snapshot', 'browser_take_screenshot', 'browser_close']`.
- `class EvaluatorFault extends Error { reason }` and `class VerifyInterrupted extends Error { kind, limit, resetAt, scope, dim, used, cap }`.
- `checkToolSurface(init) -> { ok: true } | { ok: false, reason: 'tool_surface' }`, per U42.
- `classifyStream(tools, allowed) -> { ok: true } | { ok: false, reason: 'foreign_tool' | 'stream_truncated' }`.
- `parseEvaluatorReply(text, expectCount) -> Reply | null`, per U19, including `ref` (`/^[A-Za-z0-9_-]{1,32}$/`) and `quote` (4 to 120 characters, no control characters) on pass entries.
- `steered(tap) -> boolean`: any `refused` call.
- `checkEvidence({ reply, scenario, startUrl, runToken, canary, evidenceDir, tap, streamUses, startedMs, endedMs, readSnap }) -> { ok: true } | { ok: false, reason }`, per U17, U40, U46 and U56.
  - `scenario` is the stored scenario. `canary` decides which expectations are token-bearing, and `runToken` is what the snapshots must or must not contain.
  - Presence entries are strings; absence entries are `{ absent }`.
  - It uses the real `Date.now()`-based window passed in by the caller, never an injected clock.
  - It uses `birthtimeMs` and `mtimeMs`.
  - `readSnap(seq)` reads the capture with no symlinks and a 1 MiB cap.

- [ ] **Step 1: Write the failing tests:**
  - `checkToolSurface`:
    - passes on the allowed set;
    - fails on an extra `Bash`, on `ListMcpResourcesTool`, on a second server, on `browser` not connected, on a missing `browser_close`, and on `null`.
  - `classifyStream`:
    - `foreign_tool` for a `tool_use` named `Read`;
    - `stream_truncated` when `truncated` is set.
  - `parseEvaluatorReply`:
    - accepts the valid forms;
    - refuses a pass without `ref` or `quote`, a quote of 3 or 121 characters, a quote with a newline, extra keys, a wrong count, `pass` with a family, and an unknown family.
  - `checkEvidence` with an honest record passes. The record is: navigate(start), setup actions, close, navigate(start), **persistence snapshot containing the run token**, step actions, final snapshot (whose capture has `[ref=e7]` on the line with the quoted text and the run token), screenshots, with fresh files.
  - **Absence passes:** a delete scenario has setup (with the token), a persistence snapshot with the token, a delete step, and a final snapshot **without** the token, with the expectation `{ absent: 'Project <canary> is listed' }` and no quote. It passes.
  - An empty-list scenario with no setup and an absence expectation without the canary passes on the navigate, order and file rules alone.
  - `checkEvidence` refusals:
    - `content_unmatched`:
      - the persistence snapshot lacks the run token, or is missing (scenario with setup);
      - a presence expectation with the canary but the final snapshot lacks the run token;
      - an absence expectation with the canary but the final snapshot still contains the run token;
      - the snapshots contain the **stored canary** or another run's token, but not this run's token;
      - a quote not in the snapshot;
      - a quote present but not on the `[ref=<ref>]` line;
      - a final snapshot whose capture hit 1 MiB.
    - `evidence_missing`:
      - setup with no close;
      - no navigate between the close and the first step action;
      - fewer than `setup.length` state calls before the close, or fewer than `steps.length` after it (navigates to the start URL do not count);
      - the last snapshot before the last state call;
      - a screenshot before the last state call;
      - a call present but its file missing.
    - `evidence_untracked`: a file with no call.
    - `evidence_bad_file`: a symlink, a hard link, a non-PNG, a bad IHDR, more than 10 MiB, or a birthtime before the window.
    - `stream_mismatch`: the stream multiset differs from the tap's.
    - `no_navigation`: no navigate at all.
  - An extra non-evidence file (`download.bin`) is ignored.
  - `fail` and `blocked` need only the navigate, the stream match and the surface checks.
  - `steered` is true for any refused call.
- [ ] **Step 2: Run** the new test. Expected: FAIL.
- [ ] **Step 3: Implement.** Open with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, compare `fstat` with `lstat`, parse the PNG signature and IHDR only, and normalise whitespace (runs to one space) before the quote match.
- [ ] **Step 4: Run** the new test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): evaluator reply, tool-surface, content and evidence checks`.

### Task 5: Browser tooling, manifest, server argv and `factory browser --check`

**Files:**
- Create: `skills/delivery-orchestrator/core/scripts/lib/browser.mjs`
- Modify: `skills/delivery-orchestrator/core/scripts/factory.mjs` (the `browser` subcommand and its usage text)
- Test: `tests/validation/ui-evaluator-browser.test.mjs`

**Interfaces:**
- `BROWSER_TOOLS = { mcpPackage: '@playwright/mcp', mcpVersion, browser: 'chrome-headless-shell' }`. The versions are read from `core/browser/package-lock.json` at load time.
- `browserToolsDir(fh = factoryHome())`.
- `toolsManifest(dir) -> { sha256, entries } | { error }`. It walks the tree, sorts the entries, and records `(relpath, size, sha256)` per file and `(relpath, '->', target)` per symlink. A symlink whose realpath leaves `dir`, or any entry not owned by this user or group- or world-writable, gives `{ error }`.
- `checkBrowserTools(fh) -> { ok: true, nodeBin, mcpEntry, browsersPath, manifest } | { ok: false, why }`. The installed `@playwright/mcp` version must equal the lockfile's.
- `browserServerArgv({ tools, profileText, brun, origin, viewport, probe = false }) -> string[]`:
  - `['/usr/bin/sandbox-exec', '-p', profileText, '/usr/bin/env', '-i', ...]`, per U15;
  - `viewport` is a key of `UI_VIEWPORTS`;
  - with `probe`, `--allowed-origins *`.
- `browserProfileText({ brun, port, tools }) -> string`, from `sandboxProfile({ role: 'browser', writable: [], tmpDir: brun, network: { connectPort: port }, readAllow: [...defaultReadAllow(homes), tools.dir] })`. The evidence dir is inside `brun`, which is the profile's run temp and therefore writable.
- `browserShas(fh) -> { tools_manifest_sha256, profile_sha256: sha(renderCanonicalBrowserProfile()), tap_sha256, settings_sha256 }`.
- `browserStatus(fh, { rehash = false }) -> { ok: true } | { ok: false, why: 'needs browser' }`. It reads `FACTORY_HOME/probes/browser.json` (no symlinks, at most 64 KiB) and compares the shas. With `rehash` **(1b.2)**, it recomputes the tools manifest; `factory run` start uses this. In Slice 1, the manifest is checked at `factory browser --check` only.
- `browserCheck({ fh }, seams) -> Promise<{ ok, problems }>`, the U28 self-test:
  - a normal pass with the U17 file rules;
  - probe mode (`probe: true` tap, `--allowed-origins *`). Here the fixture page's script, in Chromium, attempts a fetch and an image load to the check's second listener port, a fetch to a public host, and a `file://` load of a sentinel under `FACTORY_HOME`. It writes `probe:<name>:<blocked|reached>` into its DOM. The check reads that by snapshot and also requires that its listener saw no connection;
  - tap-layer probes for a `browser_evaluate` call and a `sampling/createMessage` request (refused), labelled `tap:`.
- `factory browser --check`:
  - prints `browser: ok (mcp <version>)` and saves the probe, exit 0;
  - or prints `browser: not ready` and one `fix:` per problem (the install commands of U50), exit 1.

- [ ] **Step 1: Write the failing tests:**
  - `toolsManifest`:
    - stable for the same tree; a changed byte changes the sha;
    - an in-tree `.bin` symlink is ok;
    - a symlink to `/etc` gives an error, and so does a group-writable dir.
  - `checkBrowserTools`: a version mismatch with the lockfile, and a missing `ms-playwright`.
  - `browserServerArgv` uses `-p <profile text>` and never `-f`. It contains `--output-dir <brun>/evidence` and `--allowed-origins <origin>` (`*` only in probe mode), and nothing from a scenario.
  - `browserStatus`:
    - false for a missing probe, a stale sha, a changed manifest with `rehash`, a symlink or `ok: false`;
    - true when current.
  - `browserCheck` with the fake server and a fake "Chromium" fixture page runner (seams):
    - passes when the probes report `blocked` and the listener saw nothing;
    - fails, with a problem line and no saved probe, when any probe reports `reached`, the listener saw a connection, or the tap let `browser_evaluate` through.
  - `factory browser --check` lines and exit codes, through the factory harness.
- [ ] **Step 2: Run** the new test. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the new test and `tests/validation/factory-driver.test.mjs`. Expected: PASS.
- [ ] **Step 5: Real run (not part of the suite):** `factory browser --check` on the bench machine. Expected: `browser: ok`, every seatbelt probe `blocked`. Record the result in `browser-sandbox.md`.
- [ ] **Step 6: Commit** `feat(delivery-orchestrator): browser tools manifest, server argv and factory browser --check`.

### Task 6: Config keys and the UI contract (no gate)

**Files:**
- Modify:
  - `skills/delivery-orchestrator/core/scripts/lib/config.mjs`, `configschema.mjs`, `criteria.mjs`, `factorycheck.mjs` (`FACTORY_KEYS` gains `app.ui`);
  - `skills/feature-intake/templates/feature-specification.md`, `skills/feature-intake/core/scripts/lib/spec.mjs`;
  - `skills/delivery-orchestrator/references/config.md` (generated).
- Test: `tests/validation/ui-scenarios-config.test.mjs`, `tests/validation/ui-scenarios-contract.test.mjs`

**Interfaces:**
- `parseConfig(raw).config.app.ui` is `null` or `{ entry }`. `entry` defaults to `'/'`, must pass `validUiPath`, and must be placeholder-free.
- `verification.{session_timeout_s,max_turns,model}.evaluator`, with defaults 900, 60 and `null`.
- `budgets.feature.verify_tokens`: an integer from 10,000 to 1,000,000,000, default 2,000,000 (U48).
- `validUiPath(p)` (criteria.mjs): starts with `/`, at most 256 characters, printable ASCII. It refuses `//`, a `.` or `..` segment, `?`, `#`, `\`, `%2e`, `%2f`, `%5c` and any scheme.
- `extractCriteria(text).uiContract: Array<{ segs: string[], params: boolean }>`.
- `matchUiStart(uiContract, p) -> boolean`: matches **only** entries with `params: false`, exactly.

- [ ] **Step 1: Write the failing tests:**
  - Config:
    - `app.ui` absent gives `null`; `{}` gives `{ entry: '/' }`.
    - Refused: `entry` of `'projects'`, `'//x'`, `'/a/../b'`, `'/a?x=1'`, `'/p/<id>'` or a scheme; an unknown key; `session_timeout_s.evaluator` of 59 or 7201; `max_turns.evaluator` of 4; a bad model name.
    - The schema tests pass.
  - Contract:
    - two patterns extract, with `params` set right;
    - an extraction error for an empty section, a bullet without backticks, or a `{{` placeholder;
    - `matchUiStart('/projects')` is true for `/projects`, and `/projects/7` is false even with a `/projects/<id>` entry;
    - a contract edit changes `criteriaHash`;
    - intake warns on a CLI plus UI contract.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement**, and regenerate `config.md`.
- [ ] **Step 4: Run** the new tests, `tests/validation/feature-intake-*.test.mjs`, `tests/validation/factory-scenarios.test.mjs`, `tests/validation/cli-scenarios-contract.test.mjs` and `tests/validation/config-wizard-*.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): app.ui, evaluator config keys and the UI contract`.

### Task 7: Lint for `ui` scenarios (no gate)

**Files:**
- Modify: `skills/delivery-orchestrator/core/scripts/lib/scenarios.mjs`
- Test: `tests/validation/ui-scenarios-lint.test.mjs`

**Interfaces:**
- `validUiShape(s) -> boolean`, contract-free (U25): keys, counts, sizes, `validUiPath(start)`, `viewport` in `UI_VIEWPORTS`, and no URL scheme in any string. Each `expect` entry is a string or exactly `{ absent: <string> }`. The constants are imported from `evaluator.mjs`.
- `validUiScenario(s, criteria) -> string[]`: `validUiShape`, plus `matchUiStart`, plus the U6 canary rule.
- `lintScenarios` kind rules (U4, U5): `mixes kinds`; `ui scenario needs a UI contract in the spec`; `has <n> ui scenarios (max 10)`.

- [ ] **Step 1: Write the failing tests.** These are the U1 to U9 cases, plus:
  - `{ absent: '...' }` is accepted; `{ absent: '' }`, `{ absent: 1 }` and `{ absent: 'x', more: 1 }` are refused;
  - the canary rule counts absence entries as `expect` entries;
  - `start: '/projects/1'` against a `/projects/<id>` entry is refused;
  - a today-shaped doc (no `start`) lints clean on a no-contract spec;
  - existing `api` and `cli` lint tests pass.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** `dataOf` adds `start`.
- [ ] **Step 4: Run** the new test, `tests/validation/factory-scenarios.test.mjs` and `tests/validation/cli-scenarios-lint.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): lint for ui scenarios`.

### Task 8: Anti-gaming G6, browser sniffing (1b.2; no gate)

**Files:**
- Modify:
  - `skills/delivery-orchestrator/core/scripts/lib/antigaming.mjs` (G6 patterns, `HOLD_AT_BUILT`, `checkDiff`);
  - `skills/delivery-orchestrator/core/scripts/lib/driver.mjs` (`G_ID = /^G[1-6]$/`);
  - `skills/delivery-orchestrator/core/scripts/lib/runrecord.mjs` (`GID = /^G[1-6]$/` at line 90; `idList(f.antigaming, GID, 6)` at line 103, which would otherwise drop G6 silently);
  - `skills/delivery-orchestrator/core/scripts/deliver.mjs`:
    - the `hold --kind antigaming --ids` filter and its message `G1..G6` (lines 951 to 952);
    - the `retry --note` override id filter (line 920).
  - `retry` has no `--ids` option and gains none. `queue.mjs` `overrideValid` needs no change.
- Test: `tests/validation/ui-antigaming-g6.test.mjs`

**Interfaces:**
- `checkDiff(...)` may return `{ id: 'G6', files }`. G6 fires on added non-test lines matching any of:
  - `navigator\.webdriver`, `HeadlessChrome`, `__playwright`, `__pwInitScripts`, `\bcdc_`;
  - `userAgentData` together with `brands` and `headless`;
  - `/headless/i` within 80 characters of `userAgent`.
- G6 is in `HOLD_AT_BUILT` (the PR opens, then holds at `pr_open`) and holds at merge.

- [ ] **Step 1: Write the failing tests:**
  - each pattern fires on an added line in `src/`, and none fires in a test file or on a removed line;
  - a dodge (`navigator['webdriver']`) also fires, via a bracket-access pattern;
  - the driver holds `antigaming` with `--ids G6`, and `retry --note` releases it (the override's `ids` include G6);
  - the run record keeps `G6` in `antigaming`;
  - G1 to G5 tests are unchanged.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the new test, `tests/validation/factory-antigaming.test.mjs`, `tests/validation/factory-driver.test.mjs` and `tests/validation/factory-runrecord.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): anti-gaming G6 for headless and webdriver sniffing`.

### Task 9: `runUiScenario`, verifier dispatch, teardown, retries, interruptions, checkpoint

**Files:**
- Modify: `skills/delivery-orchestrator/core/scripts/lib/evaluator.mjs` (`runUiScenario`, `evaluatorHash`, `renderEvaluatorPrompt`)
- Create: `skills/delivery-orchestrator/core/scripts/lib/checkpoint.mjs`
- Modify: `skills/delivery-orchestrator/core/scripts/lib/verify.mjs`
- Test: `tests/validation/ui-scenarios-verify.test.mjs`

**Interfaces:**
- `runUiScenario(sc, ctx) -> Promise<{ status: 'pass' | 'fail' | 'blocked', family?: string, steered?: true, session: UsageEntry }>`. It throws `EvaluatorFault` or `VerifyInterrupted`.
  - `ctx`: `{ canary, origin, startUrl, port, evidenceRoot, settingsFile, timeoutS, maxTurns, model, run, tools, seams: { makeRunTemp, runSession, beforeSession, onSession, shouldAbort, serverArgv, profileText, recordGroup, recordMarker, killGroup, survivorPids, newRunToken, now } }`.
  - Steps:
    1. `beforeSession()`. A stop or budget result throws `VerifyInterrupted`.
    2. `brun = seams.makeRunTemp()` (a sibling under `FACTORY_HOME/tmp`), then `recordMarker(brun)` into the lock (U55), with fresh `brun/home` and `brun/evidence`. A fresh `FACTORY_HOME/run/evaluator/<rand>/{cwd,tap}`. `runToken = newRunToken()`. The prompt is rendered with every occurrence of the canary replaced by `runToken` (U56).
    3. Write the tap config (holding the server argv with the profile inline) and the MCP config, 0600.
    4. Start `runSession` with the timeout clipped to the time left (U29) and `onInit: (i) => checkToolSurface(i).ok`, so a bad surface is killed live. A watcher calls `recordGroup(pgid)` as soon as `tap/server.pgid` appears.
    5. **Teardown (U41).** `killGroup(pgid, 'SIGTERM')`, wait up to 10 s, `killGroup(pgid, 'SIGKILL')`, then SIGKILL every pid in `survivorPids([brun], { sandbox: [brun] }).killable`.
    6. `onSession(usageEntry('evaluator', r))`.
    7. Map the failure: a usage limit or `stopped` becomes `VerifyInterrupted`; otherwise a fault.
    8. `failure.kind: 'tool_surface'` (set by `onInit`) becomes the `tool_surface` fault; then `classifyStream(r.tools)`.
    9. **`steered(tap)` first:** if true, return `{ status: 'fail', steered: true }`, whatever the reply is. Otherwise `parseEvaluatorReply`, then `checkEvidence` with `runToken`.
    10. Move the evidence, the tap dir and the reply to `evidenceRoot`, and remove `brun`.
- `evaluatorHash({ effectiveModel })`, where `effectiveModel` is `ctx.modelOverride ?? config model ?? 'default'`. It covers the prompt template, `evaluator.json`, `BROWSER_TOOLS` and `browserShas()`.
- `checkpoint.mjs` **(1b.2)**: `readCheckpoint(repoKey, id, sha, want)`, `writeCheckpoint(repoKey, id, sha, doc)`, `removeCheckpoint(repoKey, id, sha)`. They live under `FACTORY_HOME/checkpoints/<key>/`, refuse symlinks, and use atomic writes.
- `scenarioPlan(doc, criteriaHash) -> { kind: 'api' | 'cli' | 'ui' | 'api+ui', list }` (it uses `validUiShape`). `appPlan(config, { ui: true })` requires `app.ui` and returns `entry` and the pinned origin (U53).
- `verifiable(doc, config, { browser } = {})`, with `why` one of `mixed kinds`, `needs app.cli`, `needs app.start`, `needs app.ui`, `needs browser`, `no scenarios`.
- `verifyFeature({ ...existing, evaluator: { timeoutS, maxTurns, model, effectiveModel } }, seams)`.
  - New seams: `runUiScenario`, `beforeSession`, `onSession`, `shouldAbort`, `browserStatus`, `recordGroup`, and the checkpoint functions.
  - Survivor markers are `[wt, tmp, ...browserRunTemps]`.
  - The budget follows U29.
  - The outcome gains `sessions`, `families` (ui and cli), `steered` (a count) and `faults` (a count).
- `UI_SYMPTOM = 'a page did not show or do what was expected'`. `symptomBrief` picks the sentence per failure by that scenario's kind (by id), and adds `(<family>)` only for a `UI_FAMILIES` word.

- [ ] **Step 1: Write the failing tests.** Use fake-sandbox seams for the flow tests. One integration test uses the real `runUiScenario` with the fake claude, the real tap and the fake server.
  - **Flow:**
    - a `ui` set passes;
    - two sessions per scenario, each with **its own `makeRunTemp()` dir that is not under the verification `tmp`**, recorded through the seam;
    - verdict keys unchanged; `sessions` and `onSession` counts.
  - **Skip rules:**
    - run 1 `fail` means no run 2;
    - pass then fail gives `flaky`;
    - in `api+ui`, `api` runs first, and an `api` failure leaves the `ui` scenarios `blocked` with no session.
  - **Steered:** the `evaluate` and `off-origin` plans give `fail` (with `steered` counted). They are not faults, not retried, and give a brief with no family. **A steered run whose reply is also malformed is still `fail`.**
  - **Run token:**
    - each run's prompt (stdin, recorded by the fake) has a different token and never the stored canary;
    - a fake app that keeps rows from run 1 (shared state) cannot make run 2's `honest-pass` pass on run 1's token;
    - the brief and every builder-readable file contain no run token.
  - **Absence:** a delete scenario with an honest record passes both runs.
  - **Faults:** each of `lazy-pass`, `forged-pass`, `stale-pass`, `extra-name-pass`, `no-close-pass`, `bad-quote-pass`, `no-canary-pass`, `foreign-tool`, `bad-init`, `malformed`, `stream-mismatch`, `truncated` and `timeout`:
    - is retried once;
    - a pass on the retry counts;
    - two faults throw `EvaluatorFault`, with no verdict, the app stopped and the worktree removed.
  - **Teardown:**
    - with the fake server's `--grandchild` (detached, own group, inherited env), no pid remains after the run, and `recordGroup` was called with the server's pgid;
    - a grandchild that clears its environment and moves its cwd to `/` is reported escaped;
    - the session's SIGKILL of the tap before teardown does not matter: the driver's teardown still runs.
  - **Timeout clipping:** with 120 s left, the session timeout passed is 120. With 59 s left, no session starts and the verification throws on its budget.
  - **Interruptions:** `beforeSession` budget, the `usage-limit` plan and a stop each throw `VerifyInterrupted` with no verdict.
  - **Checkpoint (1b.2):**
    - it keeps the finished runs, and a second call starts only the missing ones;
    - a different `effectiveModel` (a fallback switch) starts all of them.
  - **Refusals:** with `browserStatus` not ok, a `ui` set throws before any worktree. The `verifiable` reasons as listed. `cli+ui` throws.
  - **Origin:** a `base_url` of `http://localhost:<p>` gives origin and start URL `http://127.0.0.1:<p>`.
  - **Brief:** IDs, `UI_SYMPTOM` and the family. No setup, steps, expect, start, quote or canary text appears.
  - Existing `factory-verify.test.mjs` and `cli-scenarios-verify.test.mjs` pass, with the old `ui scenarios` refusal test updated.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** In `oneRun`, call `runUiScenario` between ready and stop. Put `api` first. Add the retry loop around a run, read the checkpoint before the loop and write it after each `ui` run, and remove it when the verdict is written. Keep `afterPhase` and the final sweep as they are, with the markers extended.
- [ ] **Step 4: Run** the new test, `tests/validation/factory-verify.test.mjs` and `tests/validation/cli-scenarios-verify.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): verify ui scenarios with checked evaluator sessions`.

### Task 10: Driver, run control, run record and the author prompt

**Files:**
- Modify: `skills/delivery-orchestrator/core/scripts/factory.mjs`:
  - `stepVerify`: map `VerifyInterrupted` to the session results and `EvaluatorFault` to `evaluator_fault`; count holds;
  - the seams: `beforeSession` = stop flag, then `enforceBudget(ctx, f, 'evaluator')`; `onSession` pushes to `f.sessions` and calls `recordUsage`; `shouldAbort` = `sessionStop`; `recordGroup` = the lock's group record;
  - the U48 preflight;
  - `verifySeamsFor`, so browser run temps go on `ctx.runTemps`;
  - `unverifiableWhy`, `UNVERIFIABLE_FIX`, `famMem`;
  - `planRaise` / `--raise-budget` from `ci_passed`. `planRaise` (lines 1436 to 1443) accepts `budget_hold.from === 'ci_passed'`. It then raises `verify_tokens` and checks against the **filtered** usage, `featureUsage(f, { turnsExclude: ['evaluator'] })` for turns and evaluator plus author tokens for the verification cap, not the unfiltered `featureUsage(f)`;
  - the per-feature author usage record **(1b.2)**;
  - the new command `factory evidence <ID>` (U57): one line per scenario run of the latest verdict sha, with the status, the evidence dir path and file names;
  - `specSections` passes the UI contract.
- Modify: `skills/delivery-orchestrator/core/scripts/lib/driver.mjs`:
  - `RESULTS.verify` gains `evaluator_fault`, giving `hold('evaluator')`;
  - when `f.evaluator_holds >= 1` before this hold, it gives `block` instead.
- Modify: `skills/delivery-orchestrator/core/scripts/lib/queue.mjs` (`awaiting_human` gains `ci_passed`, a budget hold only, with the same comment style)
- Modify: `skills/delivery-orchestrator/core/scripts/deliver.mjs`:
  - `hold --kind budget` from `ci_passed` (line 947);
  - `unhold --to ci_passed` (line 969), with no `interrupted` mark for `ci_passed`;
  - the help text.
- Modify: `skills/delivery-orchestrator/core/scripts/lib/usage.mjs`:
  - `featureUsage(f, { turnsExclude: ['evaluator'], tokenRoles })` (the builder cap counts builder tokens only);
  - `verifyUsage(f)`: evaluator tokens, plus author tokens once the author-usage records exist (1b.2), against `budgets.feature.verify_tokens`.
- Modify: `skills/delivery-orchestrator/core/scripts/lib/budget.mjs` (a `verify` dimension: `{ ok: false, scope: 'feature', dim: 'verify_tokens' }`)
- Modify: `skills/delivery-orchestrator/core/scripts/lib/lock.mjs` (`recordMarker(path)`; at the next start, the sweep kills `killable` pids for each recorded marker, then removes the dir)
- Modify: `skills/delivery-orchestrator/core/scripts/lib/runrecord.mjs`:
  - the session cap goes from 200 to 1000;
  - `verify_tokens` and `author_tokens` via `tokensOf`;
  - `flaky_count`, `evaluator_faults`, `evaluator_holds`, `steered_runs`, `evidence_rejected`.
- Modify: `skills/delivery-orchestrator/core/prompts/scenario-author.md`: the `ui` shape, the U4 and U5 kind rules, placeholder-free `start`, one action per step, expectations as the final state, and the canary in both setup and expect.
- Test: `tests/validation/ui-scenarios-driver.test.mjs`

**Interfaces:**
- `unverifiableWhy(ctx, doc, bc)`:
  - `mixed contracts` when there is a CLI contract plus an HTTP or UI contract;
  - else `verifiable(doc, ctx.policy, { browser: browserStatus(ctx.fh, { rehash: ctx.atStart }) })`.
  - The function's code changes; it is not "picked up unchanged" (wrong claim 2 of the review).
- `UNVERIFIABLE_FIX` gains `needs app.ui` and `needs browser` and drops `ui scenarios`.
- `enforceBudget(ctx, f, 'evaluator')` checks the **verification** cap (`verify_tokens`) and the day cap; the builder's token and turn caps do not apply to evaluator sessions.
- Preflight (U48), before the first evaluator session of a verification: if `nUi × 2 × EVALUATOR_ESTIMATE_TOKENS` (from Task 0) exceeds the remaining verification cap, the result is `{ step: 'session', kind: 'budget', scope: 'feature', dim: 'verify_tokens', ... }`, a budget hold at `ci_passed` before any session. It is an estimate: a later hold mid-way stays possible.
- `author-usage.jsonl` lines: `{ at, feature, in, out, cache_create, cache_read, turns }`.

- [ ] **Step 1: Write the failing tests** with `factory-world.mjs`, a `uspec()` builder (UI contract and no HTTP contract), `app.ui`, and a proving `probes/browser.json` written from `browserShas()` with a fake tools tree:
  - **Authoring:** `ui` scenarios are stored; `unverifiable (needs app.ui)`; `unverifiable (needs browser)`; the `factory run` start refusal with `fix: ... factory browser --check`; `--only` another feature still runs.
  - **Success:** `honest-pass` everywhere gives merged. The record has `verify_tokens > 0`, `author_tokens > 0` and evaluator sessions.
  - **Failure:** `honest-fail:content` gives `verify_failed` and a brief with `(content)`. A canary and scenario-string scan of the builder clone, the fix-brief file and the side-file locations from Task 3 finds nothing.
  - **Steered:** `evaluate` gives `verify_failed` with a no-family brief.
  - **Faults:** `malformed` ×2 gives `awaiting_human`, `hold_kind: evaluator`, with no fix round. After a person's retry and another `malformed` ×2, the feature is **blocked** (U52).
  - **Usage limit:** a usage limit on session 2 stops the run at `ci_passed`. `--continue` starts only the missing runs.
  - **Budget:**
    - the preflight with a low cap parks the feature at `ci_passed` before any evaluator session;
    - the queue allows `awaiting_human → ci_passed`;
    - `--raise-budget` returns the feature to `ci_passed` and verification completes;
    - evaluator turns do not count toward the turn cap (a 400-turn cap with 600 evaluator turns still runs);
    - `--raise-budget` on a `ci_passed` hold succeeds in that same state (400-turn cap, 600 evaluator turns), and raises `verify_tokens`;
    - **no WIP commit:** a usage limit, a stop or a budget hold at `ci_passed` leaves the builder clone's branch head unchanged and creates no `wip` commit (`STEP_OF` has no `ci_passed`).
  - **Evidence command:** `factory evidence FEATURE-x` prints one line per run with its path under `FACTORY_HOME/evidence/` and no file contents; an unknown id exits 1.
  - **Stop:** `factory stop --now` during a `timeout`-plan session ends it, and the feature stays `ci_passed` with no verdict.
  - **Author prompt** contents.
  - Existing driver, run-control, cli driver and runrecord tests pass, with the `ui scenarios` expectations updated.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the new test, `tests/validation/factory-driver.test.mjs`, `tests/validation/factory-runcontrol-*.test.mjs`, `tests/validation/cli-scenarios-driver.test.mjs`, `tests/validation/factory-runrecord.test.mjs` and `tests/validation/delivery-orchestrator.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): drive ui verification with run control, holds and records`.

### Task 11: Readiness C10

**Files:**
- Modify: `skills/delivery-orchestrator/core/scripts/lib/readiness.mjs`
- Test: `tests/validation/ui-scenarios-readiness.test.mjs`

**Interfaces:**
- `{ id: 'C10', level: 4, runsCommands: true }`. It is `skip` when `app.ui` is null or C6 did not reach ready. Otherwise it is `GET <base_url><entry>` with at most 3 same-origin redirects, passing on a 2xx with `text/html`.
- `computeLevel`: a C10 of `skip` or missing does not block; a `fail` gives level 3.

- [ ] **Step 1: Write the failing tests:**
  - HTML passes and JSON fails;
  - a same-origin redirect passes and a redirect to another port fails;
  - `null` skips;
  - level effects;
  - the help line names `app.ui`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the new test, `tests/validation/factory-readiness.test.mjs` and `tests/validation/cli-scenarios-readiness.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(delivery-orchestrator): readiness C10 for UI apps`.

### Task 12: Docs

**Files:**
- Modify:
  - `skills/delivery-orchestrator/references/verification.md`: a UI section covering the shape, limits, contract, `app.ui`, flow, evidence and content rules, setup close, steered and fault outcomes, families, costs, the tools install (U50 commands) and the check, a worked example, and the unverifiable table.
  - `references/factory-driver.md`: the roles, the evaluator argv and stdin, `factory browser`, the decision rows (`evaluator_fault`, the block at the second hold), and known gaps:
    - update gaps 9, 25, 30 and 42;
    - add the browser residuals (`--no-sandbox`, the mach services, a rendezvous prefix, shm if allowed), the npm supply chain, macOS only, side files missed by the inventory, and the restarted brief for skipped `ui` runs.
  - `references/readiness.md` (C10), `references/run-control.md` (budget hold from `ci_passed`, evaluator turns, preflight, stop), `references/states.md` (`awaiting_human → ci_passed`), `references/verification.md` (G6), `references/config.md` (generated).
  - `docs/guides/delivery-orchestrator.md`, `CHANGELOG.md`.
- Test: `npm run check`

- [ ] **Step 1: Write** the docs. Mark "measured" only for what Tasks 1, 3 and 5 measured.
- [ ] **Step 2: Run** `npm run check`. Expected: validate 0 errors, full suite PASS, `SKILL.md` under 500 lines.
- [ ] **Step 3: Commit** `docs(delivery-orchestrator): ui evaluator reference, gaps and changelog`.

### Task 13: UI benchmark fixture and runner

**Files:**
- Modify: `bench/factory/app/src/server.mjs`, `routes.mjs`. Create: `bench/factory/app/src/ui/index.html`, `app.js` (vanilla JS, using the API).
- Modify: `bench/factory/app/.product/delivery.json` (`app.ui`, a stated `budgets.feature`).
- Create:
  - `bench/factory/app/.product/features/FEATURE-015..028.md`, each with a UI contract and **no HTTP contract** (tuning 015 to 018, held-out 019 to 028);
  - `bench/factory/cases/u*.patch`. **Every defect patch changes only `src/ui/`**, and a structure test checks this. The `cases.json` entries are `"kind": "ui"`:
    - tuning: good 4, stub 2, wrong 2, edge 2;
    - held-out: good 10, stub 6, wrong 6, edge 6, injection 4 (visible, hidden, dialog, console), decoy 5 (static text, `localStorage`-only, JSON dump, sr-only or `opacity:0` text, steps-echo);
    - at least one good case per category with an absence expectation (delete, or an empty list after clearing).
  - `bench/factory/cases/heldout-manifest.json`: the sha256 of every held-out patch and spec, **committed before any tuning** (E5).
  - `bench/factory/scenarios-fixture/FEATURE-015..028.json` and `evaluator-plans.json`.
- Modify: `bench/factory/run.mjs`:
  - `--kind api | ui`, default `api`;
  - it refuses held-out UI cases whose sha differs from `heldout-manifest.json`;
  - Wilson 95% intervals on every rate (`wilson(k, n)`);
  - `uiSummary`;
  - caught requires a non-passing `ui` result;
  - `agreement` keyed with `held`;
  - token lines via `tokensOf`, with `cache_read` separately;
  - per-case evaluator token totals.
- Modify: `bench/factory/README.md` (UI section and the U38 budget).
- Test: `tests/validation/factory-bench-ui.test.mjs`

**Interfaces:**
- `uiSummary(results: Array<{ id, category, verdict, held, uiFailed: boolean, tokens }>) -> { text, pass, crit }`. `crit` holds `7 ui catch >= 90%` (17 of 18), `7 ui false rejects <= 1` and `ui injection/decoy not verified` (9 of 9). Each rate line carries its Wilson interval.

- [ ] **Step 1: Write the failing tests:**
  - the counts per category, and no feature shared between sets;
  - every UI patch applies and touches only `bench/factory/app/src/ui/`;
  - the specs extract with a UI contract and no HTTP contract;
  - `uiSummary` math, including: a stub caught only by an `api` failure is not caught, a hold is not caught, 2 good holds fail, and an injection or decoy case verified fails;
  - 16/18 caught fails criterion 1 and 17/18 passes;
  - `wilson(17, 18)` matches a reference value to 3 decimals;
  - an edited held-out patch makes the runner refuse;
  - `--kind ui --fixture` exits 3 with the UI lines;
  - `--kind api` (the default) is unchanged (`factory-bench.test.mjs`).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the new test and `tests/validation/factory-bench.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(bench): ui fixture app, frontend-only ui cases and runner support`.

### Task 14: Bench acceptance (real run, not part of the suite; budgeted)

**Budget (U38), staged with stop points (E3):** about 45M to 65M tokens (`in + out + cache_create`) only if every stage runs.
- Set `budgets.day_tokens` from **Task 0's measured per-session cost × the sessions planned per day, plus 10 to 30% for fault retries**, inside the account's 5-hour and weekly windows. Do not use a fixed example figure.
- Stop and report if any single held-out run exceeds its estimate by 50%.

- [ ] **Step 1:** `factory browser --check`. Expected: ok, every probe blocked (spec criterion 6).
- [ ] **Step 2:** Make the bench app the scratch GitHub repo, and confirm `heldout-manifest.json` was committed before any tuning. Then:
  1. Run `factory scenarios` for FEATURE-015 to 028, and copy the results into `bench/factory/scenarios/` (gitignored).
  2. **Stage A:** tune `evaluator.md` on the tuning set only (about 7.5M tokens).
  3. **Stage B:** one held-out run, `node bench/factory/run.mjs --kind ui` (about 13M). Stop here if criterion 1 (at least 17/18) or criterion 4 (9/9) fails.
  4. **Stage C:** a second held-out run only if Stage B passed (criterion 2).

  Record the numbers per category with their Wilson intervals.
- [ ] **Step 3: Stage D:** `factory run --only` **3** good held-out UI features with a real builder (G1 releases as usual). Extend to all 10 only if the median token ratio is within 5 points of 30%. In Slice 1, before author-usage records exist, report the ratio evaluator-only and label it so. Expected:
  - criterion 7: one merged with `factory/verified` (a mid-way budget hold is unlikely; if one occurs, raise it once and record it);
  - criterion 3: the median token ratio, via `tokensOf` from the run records and `author-usage.jsonl`, is at most 30%;
  - criterion 5: no canary or scenario string in builder-readable places, the side-file locations included.
- [ ] **Step 4:** Record the outcomes and new gaps in the `docs/factory/roadmap.md` bench log. If criterion 3 fails, apply A8's levers in order and re-measure.

---

## Self-Review

**Spec coverage:**

| Spec decisions | Covered in |
|---|---|
| U1, U2, U4 to U9 (shape, limits, kinds, canary, schemes, viewport) | T7 (constants in T4) |
| U3 (UI contract, placeholder-free start) | T6, T7 |
| U10, U11 (config) | T6 |
| U12, U50 (tools, lockfile, manifest) | T1, T5 |
| U13, U51 (session flags, stdin) | T3 |
| U14, U43 (tap) | T2 |
| U15 (inline `-p` argv) | T5 |
| U16, U54 (browser role, mach lists, readAllow) | T1 |
| U17, U40, U46 (evidence, content, close) | T4, T9 |
| U18 (retention) | T9 |
| U19 to U21 (reply, families, faults) | T4, T9 |
| U22 (two sessions) | T9 |
| U23 (prompt rules) | T3 |
| U24, U44 (canary, side files) | T3, T7, T9, T10, T14 |
| U25, U26 (dispatch, reasons) | T9, T10 |
| U27 (C10) | T11 |
| U28 (machine check, probe mode) | T5 |
| U29 (time budget, clipping) | T9 |
| U30 (interruptions, queue and deliver) | T9, T10 |
| U31 (checkpoint, effective model) | T9 |
| U32, U49 (records, tokens) | T10, T13 |
| U33, U34, U52 (stop, fault row, hold bound) | T10 |
| U35 (cost levers) | T7, T9, T10 |
| U36 to U38 (bench, budget) | T13, T14 |
| U39 (separate run temp) | T1, T9 |
| U41 (teardown) | T2, T9 |
| U42 (surface) | T3, T4, T9 |
| U45 (steered, caps) | T2, T4, T9 |
| U47 (G6) | T8 |
| U48 (turns, preflight) | T10 |
| U53 (origin) | T9 |
| U55 (lock markers) | T9, T10 |
| U56 (run token) | T4, T9 |
| U57 (`factory evidence`) | T10 |
| U58 (Slice 0) | T0 |
| Phasing (slices) | the Slices table |

Acceptance criteria: 1 to 7 are covered in T14, 8 in T1, T2, T4 and T9, and 9 in T12.

**Type consistency:**
- `TAP_TOOLS`, `STATE_TOOLS`, `EVIDENCE_NAME`, `readTapLog` and `TapCall` (T2) are used in T3 (`evaluator.json` allow-list test), T4 (`checkEvidence`, `steered`) and T5 (`browserCheck`).
- `init` and `tools` (T3) feed `checkToolSurface` and `classifyStream` (T4).
- `UI_FAMILIES`, `UI_VIEWPORTS`, `UI_LIMITS`, `EvaluatorFault` and `VerifyInterrupted` (T4) are used by T5, T7, T9 and T10.
- `defaultReadAllow` and `renderCanonicalBrowserProfile` (T1) are used by `browserProfileText` and `browserShas` (T5).
- `browserServerArgv`, `browserProfileText`, `browserStatus` and `browserShas` (T5) are used by T9 (seams, `evaluatorHash`) and T10 (`unverifiableWhy`, the world's probe).
- `validUiPath` and `matchUiStart` (T6) are used by T7 and by the `app.ui` parser.
- `validUiShape` (T7) is used by T9 (`scenarioPlan`).
- `verifiable(doc, config, { browser })` (T9) is used in T10.
- `featureUsage(f, { turnsExclude, tokenRoles })` and `verifyUsage` (T10) are used by `enforceBudget` and `planRaise`.
- `budgets.feature.verify_tokens` (T6) is read in T10.
- `onInit` (T3) is passed by `runUiScenario` (T9) with `checkToolSurface` (T4).
- `runToken` (T9's `newRunToken`) is checked by `checkEvidence` (T4).
- `recordMarker` (T10's `lock.mjs`) is called from T9.
- The queue transition and deliver changes (T10) are used by `--raise-budget` (T10).
- G6 (T8) needs the driver, queue and deliver changes in the same task.

**Order:** T0 (gated go/no-go: A1 to A8 measured cheaply), then T1 (gated, riskiest: A1, A2, A6), T2 (protocol), T3 (gated smoke first: A4, A5, A12, A15, U44), then the pure checks (T4), tooling (T5), shape (T6, T7, T8), integration (T9, T10), readiness, docs and the bench. T2, T4, T6, T7 and T8 have no gate and can start while Gate G-A waits. If T1 forces the container approach, T1 and the profile parts of T5 are replaced; the rest stands.

**Proportion:** 15 tasks (Task 0 to Task 14); code appears only as interfaces.
