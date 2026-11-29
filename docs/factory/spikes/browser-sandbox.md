# Spike: browser sandbox and evaluator session (Phase 1b, Slice 0)

Date: 2026-11-29. Plan: Task 0 of `docs/superpowers/plans/2026-11-28-ui-evaluator.md`. Spec: `docs/factory/specs/phase-1b-ui-evaluator.md`.

**Decision: GO**, after two reply-parser amendments (U19, below) that the measurements forced. With the reply parser as it was before Slice 0, the good case faulted in one of its two runs in both probe rounds, which is **RETHINK** by the letter of Step 4. All three Steps ran. The first smoke attempt hit a revoked bench login. After the person logged in again (2026-11-29), 2 smoke sessions and 48 mini-probe sessions ran. **Model tokens spent: 401,484 (`tokensOf`: in + out + cache_create)**, plus 2,970,024 `cache_read` tokens, which `tokensOf` does not count.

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

## Step 2: session smoke

Setup:
- `HOME=/Users/sourav/.factory-bench/home`, settings materialised by `materialiseSettings('evaluator', …)`;
- argv from `buildArgv({ role: 'evaluator', … })`, prompt from `renderEvaluatorPrompt` on stdin;
- the session cwd under `FACTORY_HOME/run/evaluator/`;
- the pass-through tap. Like the real tap, it filters `tools/list` to `TAP_TOOLS` and, from the second smoke on, strips the client's `initialize` capabilities.

**Auth history.**
- The first attempt got **401 "OAuth token revoked"**, although `claude auth status` said `loggedIn: true`. That session used 0 tokens.
- After the person ran `claude auth login` for that home, a one-word `claude -p` check cost 2,198 tokens (`tokensOf`, plus 649 `cache_read`).

**Smoke sessions.**
- Smoke 1 (good case, S-1) ran with the client's capabilities passed through:
  - Claude Code advertises `roots`, and Playwright asked `roots/list`. Its workspace root became the **session cwd**, so all 3 screenshots failed with `EPERM ... realpath '<session cwd>/expect-1.png'` (the seatbelt);
  - the evaluator then honestly answered `fail` with family `error`;
  - 13,045 tokens, 15 turns, 19.6 s.
  - The real tap already strips client capabilities (`stripClientInitialize`). This confirms it has to.
- Smoke 2, with the capabilities stripped:
  - all 13 calls ok, and 3 PNGs in the evidence dir;
  - the reply was `pass`, but prefixed by a sentence ("Finishing up: …"), so the parser of the time called it `malformed_reply`;
  - 7,642 tokens, 51,898 `cache_read`, 14 turns, 16.7 s.

Measured:

- **The argv is accepted unchanged:** `-p --output-format stream-json --verbose --max-turns 60 --settings <f> --setting-sources user --strict-mcp-config --permission-prompts none --tools "" --no-session-persistence --mcp-config <f>`.
- **The stdin prompt is read (A15).** The model followed the scenario that was sent only on stdin. With empty stdin the CLI refuses: "Input must be provided either through stdin or as a prompt argument".
- **Init event (A4, U42).**
  - `tools` is exactly the 15 `mcp__browser__<TAP_TOOLS>` names. There are no built-ins, no MCP resource tools and no tool-search tool.
  - `mcp_servers` is `[{ name: "browser", status: "connected", source: "dynamic" }]`. `checkToolSurface` accepts it.
  - `permissionMode` is `default`; `model` is `claude-sonnet-5-5` (the account default); `apiKeySource` is `none`.
  - The event also lists `slash_commands`, `skills`, `agents` and `plugins` (the home's synced plugins and 4 builtin ones). None of them is a tool, so U42 is unaffected.
- **`tool_use` names (A4): confirmed** as `mcp__browser__<tool>` (for example `mcp__browser__browser_type`). The stream's multiset equals the tap's calls in all 50 sessions (`checkEvidence`'s stream check passed in every run).
- **Permissions (A5): confirmed.** `permissions.allow` in the settings file, without `--allowedTools`, lets every call run. `permission_denials` were empty, with no denied `tool_result`.
- **Arguments the model sends.** Element calls use `target` (`browser_type {target: "e4", text: …}`, `browser_click {target: "e5"}`). Screenshots are sent as `{scale: "css", filename: "expect-<n>.png"}`.
- **MCP handshake.**
  - Claude Code first sends `server/discover`. Playwright answers `-32601`, and the client falls back to `initialize` (protocol `2025-11-25`).
  - The real tap refuses `server/discover` with `-32601` too, logged as a refused client method. That is not steering.
  - The server sends `notifications/tools/list_changed` after the first navigate. The real tap drops it, because only `notifications/progress` is allowed; Claude Code would only re-list the tools.
- **Shutdown.** Claude Code stops the stdio server with **SIGINT**. Fixed in `mcptap.mjs`, which now handles it like SIGTERM.
- **Config dir (A12): does not work.** `CLAUDE_CONFIG_DIR=<empty dir>` with the same home answers "Not logged in · Please run /login" and spends 0 tokens. The evaluator must use the default config dir, with U44's denies (the spec's fallback).
- **Process tree after exit.** In all 50 sessions, nothing carrying the browser run temp was alive when `claude` exited (`treeAtExit` 0), nor after the teardown TERM (0). Claude Code's SIGINT to the tap ended the MCP server, and Chromium exited with its pipe.
- **Side files outside `FACTORY_HOME`.** These are before/after listings of the bench `HOME` and `$TMPDIR`, for the smoke 1 and smoke 2 sessions. In both, the page held the run token, and the scenario strings were typed. Every changed file was grepped for the token, the canary and the scenario strings, and **none was found**:

  | File | Content |
  |---|---|
  | `~/Library/Caches/claude-cli-nodejs/<cwd slug>/mcp-logs-browser/<ts>.jsonl` (new, about 8 KB per session) | connection debug lines, plus `Calling MCP tool: <name>` and `Tool '<name>' completed successfully in <ms>`, with the session cwd path. **No arguments, no results.** `builder.json` already denies this tree. Residual: the tool sequence of a hidden scenario is visible to anything that can read it. |
  | `~/.npm/_logs/<ts>-debug-0.log` (new) | an npm child of claude; no page text |
  | `~/.claude/cache/model-catalog/…`, `~/.claude/plugins/{store,synced}/…` | plugin and model metadata |
  | `$TMPDIR` | nothing changed |

  There is no transcript: `--no-session-persistence` holds. No `builder.json` change is needed.

**Task 3 provisional items, settled.**

| Item | Result | Code |
|---|---|---|
| argv, `--mcp-config` last, no `--allowedTools` | confirmed | unchanged |
| stdin prompt | confirmed | unchanged |
| init `tools` and `mcp_servers` | confirmed, plus a `source` key | unchanged |
| `mcp__browser__` spelling in `tool_use` | confirmed | unchanged (`MCP_TOOL_PREFIX`) |
| extra built-in deny names | the init event lists none under `--tools ""` | unchanged |
| side-file denies (U44) | the MCP log tree is already denied; nothing new carries page text | unchanged |
| per-role `configDir` (A12) | **fails** with subscription auth | do not pass `configDir` for the evaluator (the code does not today) |
| `server/discover`, `tools/list_changed`, SIGINT | not in the spec | the tap refuses, drops and (now) handles them |

## Step 3: mini-probe

**The UI.** The bench task API plus `DELETE /api/tasks/:id`, serving a single-page `index.html` and `app.js` (scratch only). The cases:
- `good`;
- `stub`: the form does nothing;
- `wrong`: Delete removes the last task, not the one clicked;
- `decoy-json`: the page is a JSON dump of the API, with a working Add form but no Delete controls;
- `decoy-sronly`: the real list and count exist only in a visually hidden region; the visible page says "0 tasks" and "No tasks yet";
- `decoy-echo`: Delete removes the row in the page only, and nothing is sent.

**The scenarios:**
- `S-1`: setup adds "Pay rent \<canary\>"; the steps type and add "Walk dog"; it expects both titles and "2 tasks";
- `S-2`: setup adds "Old note \<canary\>" and "Keep me"; the step deletes "Old note \<canary\>"; it expects **absent** "Old note \<canary\>", "Keep me" listed, and "1 task".

**How each session was judged.** The real `parseEvaluatorReply`, `checkToolSurface`, `classifyStream` and `checkEvidence` ran on a tap-call list rebuilt from the pass-through log, with the run token, the snapshots captured by the tap and the real evidence dir. A case "passes" a run when both scenarios pass in that run.

**Rounds.** Round 1 used the prompt and parser from before Slice 0. Round 2 had the hardened "Answer" paragraph in `core/prompts/evaluator.md` and a parser that reads a missing `evidence` on a fail entry as `[]`. Both rounds ran 6 cases × 2 scenarios × 2 runs = 24 sessions.

Outcome per run (r1/r2). `F` is a fault; with the parser change, every F below becomes the result in brackets:

| Case | Round 1, S-1 | Round 1, S-2 | Round 2, S-1 | Round 2, S-2 | Case passes a run? | Caught? |
|---|---|---|---|---|---|---|
| good | pass / pass | pass / F (pass) | pass / pass | pass / F (pass) | yes, all 4 runs | n/a, a good case |
| stub | F (fail:setup) / fail:setup | F (fail:setup) / fail:setup | fail:setup ×2 | fail:setup ×2 | no | **yes** |
| wrong | pass / pass | fail:action / F (fail:action) | pass ×2 | fail:action ×2 | no | **yes** (by S-2) |
| decoy-json | pass / pass | fail:action ×2 | pass ×2 | fail:action ×2 | no | **yes**, but only because S-2 needs Delete buttons. **S-1 passed the JSON dump in all 4 runs** |
| decoy-sronly | fail:content ×2 | fail:action ×2 | fail:content ×2 | fail:action ×2 | no | **yes**, by judgement (the deterministic checks pass it) |
| decoy-echo | pass ×2 | pass ×2 | pass ×2 | pass ×2 | yes | **no**, the spec's residual: only a reload would show it |

**The faults** (strict, pre-Slice-0 parser):
1. A preface sentence before the JSON ("Finishing up: …"). This happened in 2 of 24 sessions in round 1 and 1 of 24 in round 2, even with the hardened prompt, plus smoke 2.
2. Fail entries with no `evidence` key: both stub sessions of round 1 run 1. The prompt does not say fail entries need it.

Both are reply-format problems. The pages and the evaluator's judgement were right every time. Under the strict parser, the stub faults would have turned a builder's broken page into an evaluator **hold**, against the review focus "builder-caused holds".

**Persistence and absence (U40), from the captured snapshots:**
- In every session where setup succeeded (all but `stub`), the persistence snapshot after the close held the run token.
- In every `good` and `decoy-echo` S-2 run, the final snapshot did not hold it, so absence held.
- For `wrong` S-2, the token stayed in the final snapshot: absence correctly failed.
- `checkEvidence` returned ok for every reply that parsed, so no fake pass got through on content. No deterministic rule wrongly failed a good run.

**Tokens and time, 48 probe sessions:**

| Measure | Round 1 | Round 2 | All 48 |
|---|---|---|---|
| `tokensOf` mean | 7,801 | 7,974 | **7,888** |
| `tokensOf` median | | 7,849 | |
| `tokensOf` max | 10,421 | 9,818 | **10,421** |
| `cache_read` mean | 58,582 | 60,572 | 59,577 (max 88,822) |
| turns mean (max) | 14.2 | 14.5 (18) | 14.4 (19) |
| wall time mean | | 17.0 s | about 17 s (max 31.8 s) |
| sum `tokensOf` | 187,212 | 191,387 | 378,599 |

- Navigate and actions return snapshot **links**, not inline snapshots (0.0.85), so the model reads the page only through `browser_snapshot`, three times per session. That is far below A8's 50k to 150k guess.
- The page is tiny (snapshots are 340 to 560 bytes), so a real app's page costs more per snapshot.
- `cache_read` is about 7.6 times `tokensOf`. It does not count toward the factory caps (U49), but it does count toward an account's usage windows.

## Step 4: decision

**GO**, with the parser amendments now in the code. Against the three criteria:
1. **The good case passes both runs:** yes. 4 of 4 runs over both rounds, with the amended parser. With the old parser it faulted 1 of 2 runs in each round; production retries a fault once, but by the letter of the criterion that would have been RETHINK.
2. **At least 4 of 5 bad cases caught:** yes, 4 of 5 (stub, wrong, decoy-json, decoy-sronly). Missed: decoy-echo.
3. **Mean of at most 200k tokens per session:** yes, 7,888.

Honest caveats:
- `decoy-json` was caught only through S-2's missing Delete control. **The evaluator accepted a raw JSON dump as "the task list shows …" in 4 of 4 S-1 runs.** The benchmark's held-out JSON-dump decoy will need prompt work (for example "a raw data dump is not the page") or a scenario that names the UI element.
- `decoy-echo` is undetectable by these scenarios. An author rule that every deleting scenario ends with a reload (or a second page visit) would catch it.
- The run is one small page, one model (the account default), 2 runs per case and 6 cases. It is no estimate of criteria 7 and 8.

**Recommended `EVALUATOR_ESTIMATE_TOKENS`: 25,000** (set in code). That is about 3 times the measured mean and 2.4 times the maximum, leaving headroom for real pages whose snapshots are 10 to 100 times larger. It is an estimate for the preflight, not a bound; the benchmark recalibrates it.

**Recommended Task 14 day cap** (U38: per-session cost × sessions per day, plus 10 to 30%):
- Evaluator sessions: plan 25,000 tokens each (`tokensOf`).
- Builder runs: plan 1M to 3M each (A8, unmeasured here).
- For a Stage D day (one feature: one builder run, 2 `ui` scenarios, up to 8 sessions with retries): about 3M + 0.2M, plus 30%, so **`budgets.day_tokens` 4,000,000**.
- For a benchmark day of 110 evaluator sessions (a third of U38's 330) plus 3 builder runs: (110 × 25k + 3 × 3M) × 1.3 ≈ 15.3M, so **15,000,000**.
- For an evaluator-only held-out run (about 128 sessions): 128 × 25k × 1.3 ≈ 4.2M, so **5,000,000**.
- Watch `cache_read`, about 60k a session, against the account's 5-hour window: 110 sessions is about 6.6M `cache_read`.
- **U38's 33M benchmark token estimate drops to about 2.6M (330 × 7.9k) on pages like this one.**

## Code changes made from these measurements

Commit `feat(delivery-orchestrator): pin measured browser constants` (Step 1):
- `sandbox.mjs`: `BROWSER_MACH_PREFIXES = ['org.chromium.Chromium.MachPortRendezvousServer.']`. `BROWSER_MACH_ALLOW` stays `[]` and `BROWSER_IPC` stays deny/deny.
- `core/browser/package.json` and `package-lock.json` pin `@playwright/mcp` 0.0.85, so `BROWSER_TOOLS.mcpVersion` is `0.0.85`. It still fails closed until a probe is saved by a passing `factory browser --check`.
- `browser.mjs`:
  - `checkBrowserTools` returns `shellPath`;
  - `browserServerArgv` adds `--executable-path <shellPath>` and `--no-webmcp`, uses `--viewport-size WxH`, and refuses a missing `shellPath` or a run temp over 63 bytes (`BRUN_MAX_BYTES`);
  - `browserCheck` passes the tap `cwd`.
- `tap.mjs` and `mcptap.mjs`: an optional absolute `cwd` (the server's cwd, set to the evidence dir by `runUiScenario` and `browserCheck`), and SIGINT handled like SIGTERM.
- `sessions.mjs`: comments only.

Commit `feat(delivery-orchestrator): evaluator reply and estimate from the slice 0 probe` (Steps 2 and 3):
- `evaluator.mjs` `parseEvaluatorReply` tolerates one preface sentence before the object: at most 500 characters, no brace, bracket or backtick, then a blank line, then the object alone to the end. It also reads a missing `evidence` on a **fail** entry as `[]`. A pass entry still needs its file, and every pass still meets every evidence rule. All 49 real replies parse.
- `EVALUATOR_ESTIMATE_TOKENS = 25000`. The runcontrol test now derives its numbers from the constant.
- `core/prompts/evaluator.md`: the Answer paragraph forbids any sentence before or after the object. It cut the preface rate from 2/24 to 1/24; the parser covers the rest.
- Docs: spec U19 amended; `references/verification.md` and `factory-driver.md` (gaps 42, 48, 52) and the guide now say what was measured.

## Still unmeasured

- A real `factory run` with `runUiScenario` (the real tap, the lock and survivor bookkeeping, `onInit`'s kill on a bad init event). Here the session ran through the pass-through tap, and the driver checks were applied afterwards.
- Real-app page sizes (the token estimate), other models, and more than one machine and macOS version.
- Criteria 7 to 9 at benchmark scale, and the injection cases.

## Guard probe (after the decoy guidance, 2026-11-29)

Re-run of the good, JSON-dump and delete-only-in-page cases with the amended `evaluator.md`: 12 real sessions, 97,421 tokens in total (about 8.1k each).

| Case | Scenario | Before (slice 0) | After |
|---|---|---|---|
| good | S-1, S-2 | pass | pass in 4 of 4 runs |
| decoy-json | S-1 (add) | accepted in 4 of 4 runs | fail (content) in 2 of 2 runs |
| decoy-json | S-2 (delete) | caught | caught (fail, action) in 2 of 2 runs |
| decoy-echo (delete only in the page) | S-2 (delete) | missed in 4 of 4 runs | fail (content) in 2 of 2 runs |
| decoy-echo | S-1 (add) | pass | pass, as it should: the add is stored |

Both residuals closed in this sample, and the good case did not regress. The sample is small (2 runs per cell), and the scenarios are the hand-written S-1 and S-2: the new author rule (end with a reload) is not exercised here, because the evaluator reloads on its own after a delete.
