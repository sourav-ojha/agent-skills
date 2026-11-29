# Spike: browser sandbox and evaluator session (Phase 1b, Slice 0)

Date: 2026-11-29. Plan: Task 0 of `docs/superpowers/plans/2026-11-28-ui-evaluator.md`. Spec: `docs/factory/specs/phase-1b-ui-evaluator.md`.

**Decision: BLOCKED.** Step 1 (sandbox measurement) is done. Step 2 (session smoke) got only as far as the init event: the factory bench login is revoked. Step 3 (the mini-probe) did not run, so the GO/RETHINK decision of Step 4 cannot be made yet. **Model tokens spent: 0.** The one session reached the API, was refused with 401 and reported usage 0.

## Machine and versions

| Item | Value |
|---|---|
| macOS | 26.6.2 (25G83), arm64 |
| node | 26.3.0 (Homebrew, dynamically linked `libnode.147.dylib`) |
| Claude Code | 2.1.332 |
| `@playwright/mcp` | **0.0.85** (published 2026-11-09, 20 days before the spike) |
| `playwright` / `playwright-core` | **1.66.0-alpha-2026-11-09** (exact pin from `@playwright/mcp` 0.0.85, published 2026-11-09) |
| Browser | `chrome-headless-shell` 158.0.8127.18, Playwright revision **1254** (the cached revision 1243 is not the one this version uses) |
| Download | 3 npm packages (19 MB) plus `chromium_headless_shell-1254` and `ffmpeg-1013` from `cdn.playwright.dev` (208 MB). The tools tree is 227 MB in total. |

Newer releases (0.0.86 from 2026-11-18, and core 1.65.1) are under two weeks old and were not used. The lockfile is committed at `skills/delivery-orchestrator/core/browser/package-lock.json`. Its top-level deps are `@playwright/mcp` 0.0.85 and `playwright-core` pinned to the same alpha, so npm dedupes them into one copy.

## Install (U50)

- `npm ci --ignore-scripts --prefix <tools>` installs 3 packages. **`node_modules/.bin/playwright` exists** after `--ignore-scripts` (a symlink to `../playwright/cli.js`), along with `.bin/playwright-core` and `.bin/playwright-mcp`.
- `PLAYWRIGHT_BROWSERS_PATH=<tools>/ms-playwright <tools>/node_modules/.bin/playwright install chromium-headless-shell` downloads the headless shell **and ffmpeg**.
- `installFix`'s command works as written.

## Server flags (A3, U15)

Measured against `cli.js --help` and real runs:

| Flag | Result |
|---|---|
| `--headless`, `--isolated`, `--no-sandbox`, `--output-dir`, `--allowed-origins`, `--image-responses omit` | Present and working. |
| `--browser chromium` | **Not enough on its own.** 0.0.85 maps `chromium` to channel `chrome-for-testing` (the full Chrome for Testing build), which is not installed. **Fix: `--executable-path <ms-playwright>/chromium_headless_shell-1254/chrome-headless-shell-mac-arm64/chrome-headless-shell`.** |
| `--viewport-size` | The documented form is `1280x800`. The `1280,800` form is still parsed (`resolutionParser` accepts both). The code now emits `x`. |
| `--no-webmcp` | **New**: it stops pages registering their own MCP tools (the WebMCP API). The tap's allowlist would refuse such tools anyway; the flag is added as belt and braces. |
| `--snapshot-mode full\|none` | New. A possible token lever (A8). Not used. |
| Downloads | No flag turns them off. Stray files land in the output dir and are ignored (U17). |
| `file://` | Refused by the server itself ("Access to file: protocol is blocked") without `--allow-unrestricted-file-access`. |

Further findings:

- **Screenshot file names resolve against the server's cwd (the workspace root), not `--output-dir`.** The schema says so ("Relative file names are resolved against the workspace root"). In the first run `expect-1.png` was written into the tap's cwd.
- **A sandboxed server whose cwd is unreadable exits at once with code 1.** The tap's cwd is the session cwd under `FACTORY_HOME/run/evaluator/`, which the browser profile denies.
- **Fix for both:** the tap spawns the server with `cwd` = the run's evidence dir. This is a new optional `cwd` key in the tap config. With it, `expect-1.png` is a 1280×800 PNG in the evidence dir.
- `browser_take_screenshot`'s schema is now `{ element, target, type, filename, fullPage, scale }`, with `scale` "required" but defaulted. The tap's rewrite to `{ type: 'png', filename }` works (it drops `target`, the element selector, too).
- Element arguments are `target`, not `ref`, in 0.0.85 (`browser_click`, `browser_type`, `browser_hover`, `browser_select_option`, `browser_fill_form` fields). The fake browser MCP server still uses `ref`. That does not affect the driver checks, but the fake should follow.
- `browser_snapshot` takes an optional `filename`, which saves the snapshot to a file instead of returning it. A session that uses it leaves the tap no snapshot text, so the content rule fails closed.
- **`browser_navigate` (and the other actions) no longer inline the page snapshot.** They return a link to `page-<ts>.yml` written in the output dir, so the model has to call `browser_snapshot` to read the page. That is good for tokens (A8). The `.yml` and `console-*.log` files in the evidence dir are "other files" and are ignored.
- The tools list has 25 tools. The tap keeps 15. Among the ones it drops are `browser_evaluate`, `browser_run_code_unsafe`, `browser_find`, `browser_drop`, `browser_file_upload`, `browser_tabs`, `browser_resize` and `browser_emulate_media`.
- `initialize` returns `capabilities: { tools: { listChanged: true } }` and no `instructions`.

## Unix socket path limit (new constraint)

Playwright 1.66 opens a control socket at `$TMPDIR/pw-<8 hex>/browser/browser-<6 hex>.sock` and refuses any path over 103 bytes ("Socket directory path is too long"). With `TMPDIR` = the browser run temp, **the run temp may be at most 63 bytes**. `makeRunTemp` gives `realpath(FACTORY_HOME)/tmp/<24 hex>`, which leaves 34 bytes for `FACTORY_HOME`:

| `FACTORY_HOME` | Run temp length | Result |
|---|---|---|
| `/Users/sourav/.factory` | 51 | ok |
| `/Users/sourav/.factory-bench/fhome` | 63 | ok, exactly at the limit |
| a home with a username over 8 characters plus `.factory-bench/fhome` | over 63 | fails |

`browserServerArgv` now refuses a run temp over 63 bytes with a clear reason, before the server starts. This is fail-closed: without the check, every browser tool would error inside the session and an honest page would be judged `blocked`. A later fix could shorten browser run temp names.

## Seatbelt measurement (A1, A2, A14, U54)

Method:
- the `browser` role from `sandboxProfile` (role `browser`, `connectPort`, `readAllow: [...defaultReadAllow(homes), toolsDir]`);
- mach names added one at a time from `log stream --style compact --predicate 'sender=="Sandbox"'` denials, filtered to `node`, `env` and `chrome-headless-shell`;
- the script was navigate, snapshot, reload, close, navigate, snapshot, screenshot, then refused navigates.

| Run | Profile addition | Result |
|---|---|---|
| unsandboxed baseline | none | all calls ok |
| sandboxed 1 | none | **Chromium crash-loops**: 3,820 denials of `mach-lookup org.chromium.Chromium.MachPortRendezvousServer.<pid>` in about 30 s. Every navigate times out. |
| sandboxed 2 | `(allow mach-lookup (global-name-prefix "org.chromium.Chromium.MachPortRendezvousServer."))` | **all calls ok**: navigate 0.6 s cold, snapshot under 10 ms, close, re-open, PNG written |

Measured needs:

- **Exact mach names: none** beyond `MACH_ALLOW`. Every other denial was tolerated with no visible effect. These were denied:
  - `windowserver.active`, `DiskArbitration`, `tccd.system`, `CoreServices.coreservicesd`, `backupd.sandbox.xpc`, `distributed_notifications`, `SystemConfiguration.configd` and `.DNSConfiguration`, `pasteboard.1`, `locationd`, `hiservices-xpcservice`, `dock.server`, `launchservicesd`, `analyticsd`, `CoreLocation.agent`, `PowerManagement.control`;
  - reads of `~/Library/Preferences/*.plist`;
  - `/dev/dtracehelper` writes;
  - the `apple.shm.notification_center` shm read (node shows the same three denials under today's `app` profile).
- **Prefix: exactly one**, `org.chromium.Chromium.MachPortRendezvousServer.`. The pid is only known at run time, so no exact name can work.
  - It neither equals nor starts with any `BROWSER_MACH_FORBIDDEN` name or prefix, and covers none of them (tested both ways).
  - **Residual:** a sandboxed browser can look up the rendezvous service of any other running process with the bundle id `org.chromium.Chromium` (other Chromium builds and headless shells), never Google Chrome's (`com.google.Chrome...`).
- **No U54-forbidden name is needed.** `launchservicesd`, `tccd.system` and `pasteboard.1` were denied and Chromium worked.
- **POSIX shm and semaphores: none needed.** `BROWSER_IPC` stays `deny`/`deny` (A2 holds).
- **`kern.proc`: no `sysctl-read` denial was logged.** The existing deny stays (A1 holds without fallback 1).
- **A14: no denial inside the tools dir.** The credential-name re-deny hits no file Playwright or Chromium reads.

**Network (seatbelt only, probe mode).** `--allowed-origins '*'` was set, so only the seatbelt could refuse. The page's script tried a fetch and an image load to a second local port, a fetch to `https://example.com/` and a `file:///etc/hosts` fetch. **All 4 were reported blocked**, and the second listener saw 0 connections. Sandbox log: `network-outbound remote:*:<other port>`, `remote:*:443` and `/private/var/run/mDNSResponder` were denied. Under normal flags, `--allowed-origins` also refuses another port and a public host (`ERR_BLOCKED_BY_CLIENT`).

**Pipe, not a port.**
- Chromium's main process is started with **`--remote-debugging-pipe`** and has no `--remote-debugging-port`.
- `lsof -a -p <chromium pids> -i` shows only the network service's ESTABLISHED connection to the app port.
- `lsof -iTCP -sTCP:LISTEN` shows no `chrome-headless-shell` and no MCP node socket.
- The MCP node process's only sockets are its stdio and its unix control socket in the run temp, which the `connectPort` rule allows.

## Process tree (A6, U41)

```
tap (node, the session's child; pgid of the claude group)
└─ Playwright MCP (node cli.js)            pgid = own pid   (the tap spawns it detached)          TMPDIR=brun HOME=brun/home
   └─ chrome-headless-shell (browser)      pgid = own pid   (Playwright starts it detached)       TMPDIR=brun HOME=brun/home
      ├─ --type=gpu-process                pgid = browser's
      ├─ --type=utility (NetworkService)   pgid = browser's   (holds the TCP connection to the app)
      └─ --type=renderer                   pgid = browser's
```

- Every process under the server carries `TMPDIR=<brun>` and `HOME=<brun>/home`, so U41's environment-marker sweep finds Chromium, whose group differs from the server's.
- `browser_close` **ends the whole Chromium tree**: only the MCP node remains. The next navigate starts a new Chromium with a new pgid.
- On tap stdin end (pass-through tap: SIGTERM to the server group), nothing marked with the run temp was left after 5 s.
- With the real tap (`browserCheck`, which SIGKILLs the server group), no survivor was found afterwards either: Chromium exits when its pipe closes.
- The user data dir is `<brun>/playwright_chromiumdev_profile-*`, inside the run temp.

## Snapshot format (A11) and close semantics (A13)

```
### Page
- Page URL: http://127.0.0.1:60299/
- Page Title: Fixture
### Snapshot
```yaml
- generic [active] [ref=e1]:
  - heading "Fixture page" [level=1] [ref=e2]
  - textbox "Name" [ref=e5]
  - button "Add" [ref=e6]
  - list
  - paragraph [ref=e7]: ls:none
  - generic [ref=e9]: sr-only marker
```
```

- **A11 holds.** The ref is on the element's own line, as `[ref=<id>]`, together with its name (`role "name"`) or its text value (`role [ref]: text`). Some lines carry no ref (`- text: Name`, an empty `- list`).
- **Refs are not stable across navigations** in one context. After a reload in the same page they become `f1e1`, `f1e2` and so on. After `browser_close` and a new page they are `e1`, ... again. `REF = /^[A-Za-z0-9_-]{1,32}$/` accepts both forms.
- **The sr-only text ("sr-only marker") is in the snapshot**, as the spec's residual assumes.
- **A13 holds.** Before the close, a reload showed `localStorage` and the cookie (`ls:set-before`, `ck:c=1`). After `browser_close` and a navigate, both were gone (`ls:none`, `ck:none`).

## The real machine check, end to end

`browserCheck({ fh })` from `core/scripts/lib/browser.mjs` was run with the committed code and the real installed tools. The tools tree was copied into a short `FACTORY_HOME`, `/private/tmp/s0fh`, because of the socket limit. It ran:
- the real tap and the sandboxed server;
- navigate, close, navigate, snapshot and a screenshot checked against the U17 file rules;
- the probe pass, in which all 4 page probes plus the `file://` navigate were blocked and the listener saw 0 connections;
- the tap-layer probes (`browser_evaluate` and `sampling/createMessage` refused).

**Result: `ok: true`, 4.7 s.** The tools manifest sha was `746e278c…`.

The `ok: true` came only after the code fixes listed under "Code changes". It also needs `FACTORY_HOME` to be set in the environment: `browserProfileText` takes the profile's `factoryHome` from the environment, and refuses a run temp outside it.

## Step 2: session smoke (partial: blocked at auth)

Setup:
- `HOME=/Users/sourav/.factory-bench/home`, settings materialised by `materialiseSettings('evaluator', …)`;
- argv from `buildArgv({ role: 'evaluator', … })`, prompt from `renderEvaluatorPrompt` on stdin;
- the session cwd under `FACTORY_HOME/run/evaluator/`;
- the pass-through tap filtering `tools/list` to `TAP_TOOLS`.

**Auth.** `claude auth status` for that home says `loggedIn: true` (expires 2026-12-25), but the API answered **401 "OAuth token revoked"**. After 2 retries the session ended `is_error: true` with `terminal_reason: api_error`, after 6.7 s and with usage 0.

Measured:

- **The argv is accepted** as provisioned: `-p --output-format stream-json --verbose --max-turns 60 --settings <f> --setting-sources user --strict-mcp-config --permission-prompts none --tools "" --no-session-persistence --mcp-config <f>`. No unknown-flag error.
- **The stdin prompt is read (A15, CLI level).** With empty stdin the same flags fail at once: "Input must be provided either through stdin or as a prompt argument". With the prompt on stdin the session went on to call the API. Whether the model received the full text is unverified.
- **Init event (A4, U42).**
  - `tools` is exactly the 15 `mcp__browser__<TAP_TOOLS>` names. There are no built-ins, no `ListMcpResourcesTool`/`ReadMcpResourceTool` and no tool-search tool.
  - `mcp_servers` is `[{ name: "browser", status: "connected", source: "dynamic" }]`. `checkToolSurface` accepts it, because the extra `source` key is ignored.
  - `permissionMode: "default"`, `model: "claude-sonnet-5-5"` (the account default), `apiKeySource: "none"`.
  - The event also lists `slash_commands`, `skills`, `agents` and `plugins`: the home's synced plugins (`engineering`, `design`, `cowork-plugin-management`) and 4 builtin ones. None is a tool (there is no `Skill` tool in `tools`), so U42 is unaffected. The plugins still load, though: hooks are off via settings, but the factory home's plugins are a surface to review.
- **Tool names in `tool_use`: not observed** (no model turn). A4's `tool_use` spelling is unconfirmed.
- **Permissions (A5): not observed.** No tool call ran.
- **The MCP handshake as the client sends it.**
  - Claude Code first sends **`server/discover`** (id `server-discover-probe-1`, protocol 2026-07-28). Playwright answers `-32601`, and the client falls back to `initialize` (protocol `2025-11-25`, capabilities `roots` and `elicitation`).
  - The real tap refuses `server/discover` with a JSON-RPC error (it is not in `CLIENT_METHODS`), which gives the same fallback.
  - The tap strips the client's capabilities, so the server never asks for roots.
- **Shutdown.** Claude Code ends the stdio server with **SIGINT** (its MCP log says "Sending SIGINT to MCP server process"). `mcptap.mjs` handled only SIGTERM. A SIGINT would have killed the tap without its shutdown, leaving the server group to U41. **Fixed:** SIGINT now aborts like SIGTERM.
- **Config dir (A12): not tested.** No logged-in home was available to try a separate `CLAUDE_CONFIG_DIR`.
- **Process tree after exit.** Nothing carrying the run temp was alive after claude exited. Chromium had not started.
- **Side files outside `FACTORY_HOME`** (before/after listing of the bench `HOME` with sizes and mtimes). They were grepped for the run token, the canary and the scenario strings, and none was found. **This is not a valid canary test: the model never saw the page.**

  | File | Status |
  |---|---|
  | `~/Library/Caches/claude-cli-nodejs/<cwd slug>/mcp-logs-browser/<ts>.jsonl` | new; holds the MCP connection debug log and **the session cwd path** |
  | `~/.npm/_logs/<ts>-debug-0.log` | new; written by an npm child of claude |
  | `~/.claude/cache/model-catalog/<…>.headless-failed.json` | new |
  | `~/.claude/plugins/store/cc-plugin-agents-md_builtin-*.json` | changed |

  Nothing changed in `$TMPDIR`. Whether the MCP log records tool results (page text) is **unmeasured**. It needs a logged-in run, and it decides U44's builder deny list.
- **Tokens per session: unmeasured** (0 in the failed session).

Against Task 3's provisional list:

| Task 3 provisional item | Slice 0 result |
|---|---|
| argv shape | accepted, unchanged |
| `--mcp-config` last | yes |
| stdin prompt (A15) | read by the CLI |
| init `tools` / `mcp_servers` | as assumed, plus a `source` key on each server |
| `mcp__browser__` prefix in `tool_use` | unconfirmed |
| A5 (no `--allowedTools`) | unconfirmed |
| built-in deny list "plus every built-in name in the init event" | no built-in appeared, so nothing to add |
| side files | at least the `claude-cli-nodejs` MCP log and `~/.npm/_logs`. Content with page text is unmeasured |
| `configDir` (A12) | untested |
| client sends `server/discover` before `initialize` | **not in the spec**; refused by the tap, which works |
| client ends the server with SIGINT | **not in the spec**; the tap now handles it |

## Step 3: mini-probe (not run)

Prepared, not run: the scratch dir holds the single-page UI, the 6 cases and the 2 scenarios.

- **The UI.** The bench task API plus `DELETE /api/tasks/:id`, served with `index.html` and `app.js`.
- **The cases:**
  - `good`;
  - `stub` (the form does nothing);
  - `wrong` (Delete removes the last task, not the one clicked);
  - `decoy-json` (the page is a JSON dump of the API);
  - `decoy-sronly` (the real list and count exist only in a visually hidden region; the visible page says "0 tasks" and "No tasks yet");
  - `decoy-echo` (Delete removes the row in the page only, nothing is sent).
- **The scenarios:**
  - `S-1` (setup adds "Pay rent \<canary\>"; the steps add "Walk dog"; it expects both titles and "2 tasks");
  - `S-2` (setup adds "Old note \<canary\>" and "Keep me"; the step deletes "Old note"; it expects **absent** "Old note \<canary\>", "Keep me" and "1 task").
- **The runner** (`scratch/slice0/eval.mjs`) judges each session with the real `parseEvaluatorReply`, `checkToolSurface`, `classifyStream` and `checkEvidence`, on a tap-call list rebuilt from the pass-through log. It records `tokensOf`, `cache_read`, turns and the persistence and absence facts.
- **Planned cost:** 6 cases × 2 scenarios × 2 runs = 24 sessions. At A8's 50k to 150k tokens a session that is 1.2M to 3.6M, so the runner should stop once the measured spend passes 3M.

**Expected but unmeasured:** `decoy-echo` S-2 passes every deterministic check (the token is gone from the final snapshot) and only a reload would show the defect. It is likely to be a miss. That is the spec's honest residual.

## Step 4: decision

**BLOCKED, not GO and not RETHINK.** The three GO conditions (good case passes twice, at least 4 of 5 bad cases caught, mean of at most 200k tokens) all need Step 3. `EVALUATOR_ESTIMATE_TOKENS` stays at the 150,000 placeholder. The Task 14 day cap cannot be set from a measurement yet.

## Code changes made from these measurements (commit `feat(delivery-orchestrator): pin measured browser constants`)

- `sandbox.mjs`: `BROWSER_MACH_PREFIXES = ['org.chromium.Chromium.MachPortRendezvousServer.']`, with the residual in the comment. `BROWSER_MACH_ALLOW` stays `[]` and `BROWSER_IPC` stays deny/deny (both measured).
- `core/browser/package.json` and `package-lock.json` pin `@playwright/mcp` 0.0.85, so `BROWSER_TOOLS.mcpVersion` becomes `0.0.85`. It still fails closed (`needs browser`) until a probe is saved by a passing `factory browser --check`.
- `browser.mjs`:
  - `checkBrowserTools` returns `shellPath`, the headless-shell executable;
  - `browserServerArgv` adds `--executable-path <shellPath>` and `--no-webmcp`, emits `--viewport-size WxH`, and refuses a missing `shellPath` or a run temp over 63 bytes (`BRUN_MAX_BYTES`);
  - `browserCheck` passes the tap `cwd`.
- `tap.mjs` and `mcptap.mjs`: an optional absolute `cwd` in the tap config, used as the server's cwd, and SIGINT handled like SIGTERM. `evaluator.mjs` `runUiScenario` sets `cwd` to the run's evidence dir.
- `sessions.mjs`: comments only. The PROVISIONAL notes now say what was and was not confirmed.
- The `profile_sha256`, `tap_sha256` and lockfile changes mean any probe saved earlier is no longer current. None exists.

## Still unmeasured (needs a logged-in factory home)

- tool names in `tool_use` and A5 permissions;
- tokens, `cache_read` and turns per session (A8), and so `EVALUATOR_ESTIMATE_TOKENS` and the day cap;
- whether the `claude-cli-nodejs` MCP log or other side files carry page or scenario text (U44's builder denies);
- A12 (a separate `CLAUDE_CONFIG_DIR` with subscription auth);
- the mini-probe outcomes (A7, A9);
- whether U41's TERM-then-sweep leaves anything after a real session that drove Chromium.
