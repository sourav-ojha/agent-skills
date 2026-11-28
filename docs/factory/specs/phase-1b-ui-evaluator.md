# Phase 1b spec: UI evaluator

Status: revision 1, written 2026-11-28 with nobody available to answer questions. Every open point has been decided. Each choice is recorded as **Decision** and each guess as **Assumption**, along with what breaks if it turns out wrong.
Parent spec: [phase-1-verification-gate.md](phase-1-verification-gate.md) (roles table, "UI scenarios (1b)", exit criteria 7 to 9). Roadmap: [../roadmap.md](../roadmap.md). Plan: [../../superpowers/plans/2026-11-28-ui-evaluator.md](../../superpowers/plans/2026-11-28-ui-evaluator.md).
Base: `main` at `1e92da8`. The `fix/factory-hardening` branch is not on `main` yet (commits `f368919`, `f5c3a11`), so the implementer rebases this work onto whatever lands first.

## Why

Today `verifiable()` refuses any stored set containing a `ui` scenario (`ui scenarios`), so `factory run` turns such a feature away at start. A feature whose acceptance criteria describe what a person sees or does in a web page therefore cannot get a verdict, cannot get `factory/verified` and cannot merge. Most web features have at least one such criterion. Phase 1a covers `api` and `cli`, which a deterministic checker can judge. A page described in prose cannot be judged that way, so 1b adds an LLM evaluator. It drives a real browser against the app built from the PR head, and the driver accepts its report only when the evidence the driver collected for itself backs that report up.

## Goals

- A `ui` scenario kind that the existing verifier runs. It reuses the worktree, the app sandbox, seed, start and stop, the survivor and escape checks, the verdict file (unchanged, 7 keys), `factory/verified` and the merge gate.
- **An evaluator session per scenario run.** Each is a fresh `claude -p` session whose only tools are browser tools. It reaches the app only, through a browser that runs sandboxed.
- **Evidence the evaluator cannot fake.** Screenshots go to a directory set by the driver, and a driver-owned proxy logs every browser call. A `pass` that this record does not back up is never accepted.
- **Two independent sessions per scenario.** The scenario passes only if both pass. A disagreement is `fail` with `flaky: true`, as for `api`.
- **Fail by default.** A crash, a timeout, a malformed report, missing evidence or a refused tool never yields a pass.
- **The builder learns nothing new.** The symptom brief carries criterion IDs, one fixed sentence and one word from a fixed list. It never carries page text, expectation text or evaluator prose.
- **`api` and `ui` in one feature** (a web app with an HTTP contract and page criteria), with the cheap `api` checks run first.
- **Run control.** Evaluator sessions count toward the feature and day budgets, and a usage limit, a stop or a budget hit during verification is handled by Phase 2's interruption rules.
- **Benchmark.** A UI fixture app and held-out UI cases. Exit criteria 7 (catch rate at least 90%), 8 (agreement at least 90%) and 9 (verification tokens at most 30%) are measured.

## Non-goals

- Visual or design judgement (layout, colour, "looks right"). That is Phase 5. The evaluator judges content and behaviour only.
- File uploads, downloads, drag-and-drop of files, clipboard, OAuth or third-party sign-in, pop-ups to other origins, websockets to other ports, and multi-user scenarios.
- Cross-browser runs. Chromium only.
- Accessibility audits (that is `experience-audit`).
- `cli` and `ui` in one feature.
- Linux. Verification is macOS-only today (known gap 22). The container fallback below is designed but not built.

## Anti-goals

Any one of these makes the change a failure, even if UI features verify:

- **A pass on the evaluator's word alone.** Every pass must rest on driver-collected evidence: the proxy log, files in the driver-set directory, and the stream.
- **A wider sandbox for the app.** The shared-memory and mach widening that Chromium needs applies only to the browser process tree, never to feature-branch code.
- **The browser reaching anything but the app.** That includes other localhost ports, the LAN, the internet, `file://` and the user's real browser profile, cookies or keychain.
- **Page text reaching the builder**, by any route: brief, PR body, run record, terminal line or attention entry.
- **A weaker 1a.** All current `api` and `cli` behaviour and tests stay as they are, and the verdict file keeps its 7 keys.

## Approaches considered

### Browser tool

| # | Option | Verdict |
|---|---|---|
| 1 | **Playwright MCP server over stdio, wrapped by a driver-owned proxy ("tap") and run under a per-role seatbelt profile** | **Chosen.** An off-the-shelf, accessibility-snapshot browser for LLMs. Stdio means no listening port that another local process could drive. The tap gives the driver its own record of every call and enforces an allowlist, and its lifetime is tied to the session |
| 2 | Playwright MCP over HTTP (`--port`), started by the driver | Rejected. It opens a localhost control port that the app or any other same-user process could reach, unless the profile is right. It would still need the tap for evidence, so it adds nothing |
| 3 | Claude in Chrome or a computer-use browser | Rejected. It uses the person's real browser profile (cookies, sessions, extensions), cannot be confined by the driver, and costs screen time |
| 4 | A driver-scripted Playwright run with the LLM only judging screenshots | Rejected. Scenarios are prose ("archive it"), so turning a step into an action needs the LLM to write code or selectors (`browser_run_code`). That is exactly the state-changing power we deny |
| 5 | Screenshots-only vision evaluation | Rejected. It costs more tokens, is less precise than snapshot text, and produces no DOM evidence |

### Sandbox for the browser

| # | Option | Verdict |
|---|---|---|
| 1 | **A new `browser` role in `sandboxProfile`**: the app profile plus a measured mach-lookup allowlist, POSIX shared memory only if measured as needed (by name prefix where possible), network to `localhost:<app port>` outbound only, unix sockets inside its own run temp, writes to the evidence dir and run temp, and reads of the pinned tools dir | **Chosen.** It is the narrowest change, and app code keeps the current profile byte for byte |
| 2 | Widen the shared profile (allow shm and more mach for every verifier profile) | Rejected. The widening would also apply to feature-branch code (anti-goal 2) |
| 3 | An unsandboxed browser, with Chromium's own sandbox and Playwright's `--allowed-origins` | Rejected. The origin allowlist is a browser setting, not an OS boundary: a renderer bug, `file://` or a subresource trick reaches the disk and the network |
| 4 | A Linux container (Chromium in Docker or Colima) with only the app port forwarded | **Fallback** if option 1 cannot be made to work (Task 1 spike). Strong isolation, but it needs a container runtime the factory does not depend on today |

### Session granularity

| # | Option | Verdict |
|---|---|---|
| 1 | **One session per scenario run** (two per scenario), each with a fresh seed, app start, browser and evidence dir | **Chosen.** The runs are independent, each tool call is attributed to exactly one scenario, the app state is clean, and a failure stays in one run |
| 2 | One session per feature, all scenarios in sequence | Rejected. App state leaks between scenarios, attributing calls needs markers the evaluator could fake, and one injected page poisons every scenario's judgement |

### Evidence authority

| # | Option | Verdict |
|---|---|---|
| 1 | Stream only (`tool_use` events in `stream-json`) | Rejected as the only source. Its shape for MCP tools is an assumption (A4), and it cannot say which file a call wrote |
| 2 | **The tap log is authoritative, cross-checked against the stream** | **Chosen.** The tap is driver code, sits between the session and the browser, and writes where neither the session nor the browser can |

## Design

### Trust model (1b rows)

| Process | Trusted | Sandbox | Reads | Writes | Network |
|---|---|---|---|---|---|
| Driver | yes | none | everything it needs | `FACTORY_HOME`, clones | GitHub |
| Evaluator session (`claude -p`) | no | none (it has no built-in tools; Claude Code's own sandbox settings are enabled as belt and braces) | its prompt (one scenario) | nothing | the model API (Claude Code itself) |
| Tap (`core/scripts/mcptap.mjs`) | yes (driver code; parses untrusted JSON-RPC) | none | its config | its log dir under `FACTORY_HOME/run/evaluator/` | none (stdio only) |
| Playwright MCP server + Chromium | no (they render untrusted pages) | **`browser` profile** | the pinned tools dir, system libraries and fonts, node | the evidence dir, its run temp | `localhost:<app port>` outbound only; unix sockets inside its run temp |
| App (feature-branch code) | no | the app run profile, **unchanged** | worktree, toolchains | worktree, run temp | `localhost:<app port>` bind and connect |

### Decisions

Scenario shape and authoring
- Decision: **U1** The `ui` shape is kept and extended: `{ id, covers, kind: "ui", start?, viewport?, setup?, steps, expect }`. `setup`, `steps` and `expect` stay prose strings (500 characters max, as today), because the author cannot know selectors and must not depend on them. `start` (a page path) and `viewport` are new and optional. Unknown keys are refused. Reason: the evaluator needs to know where to begin and what size to emulate, and nothing else should be steerable by the scenario.
- Decision: **U2** Limits (`UI_LIMITS`): `setup` 0 to 20 entries, `steps` 1 to 20, `expect` 1 to 10, together at most 8 KiB of UTF-8, and at most 10 `ui` scenarios per feature. Reason: each `ui` scenario costs two sessions, so the cap bounds cost at 20 sessions per feature.
- Decision: **U3** A new optional spec section, `## UI contract`, lists one backticked page path per bullet (`` `/projects` ``, `` `/projects/<id>` ``). `<name>` matches one non-empty path segment with no encoded `.`, `/` or `\`. A scenario's `start` must match a pattern exactly: no query, no fragment. The section is part of the canonical spec, so `criteria_hash` covers it. Reason: page paths are implementation choices unless the spec fixes them. This mirrors D9 (the HTTP contract) and the CLI contract.
- Decision: **U4** When to use `ui`. A `ui` scenario is allowed only when the spec has a UI contract, or has neither an HTTP nor a CLI contract. Without a UI contract, `start` must be absent or `/`, and the evaluator begins at `app.ui.entry`. A spec with an HTTP contract and no UI contract gets `api` scenarios only, as today. Reason: `api` checks are free and deterministic, so `ui` is used only where the spec says pages matter.
- Decision: **U5** Allowed kind combinations: all `api`, all `cli`, all `ui`, or `api` plus `ui`. `cli` with anything else is `mixed kinds`. A spec with a CLI contract and either an HTTP or a UI contract is `mixed contracts`. Reason: `api` and `ui` need the same app plan (start, seed, port), while `cli` has no app.
- Decision: **U6** Canary rule for `ui`: a scenario that has `setup` must include the canary in its setup and in at least one `expect` entry. Reason: the canary changes on every authoring, so a stub cannot show a hard-coded page that matches. The page must really have stored and rendered the data the evaluator typed. This is the strongest cheap defence against static decoys.
- Decision: **U7** No URL schemes anywhere in a `ui` scenario's strings (`scheme://`, `javascript:`, `data:`, `file:`, any case). The evaluator never types a URL other than the start URL, which the driver builds.
- Decision: **U8** Expectations describe the state **after the last step**. An intermediate state ("a confirmation dialog appears") gets its own scenario that ends there. The author prompt says so. Reason: the evidence rule checks the final state (U17).
- Decision: **U9** `viewport` is one of `desktop` (1280×800, the default) or `mobile` (390×844). Free sizes are refused.
- Decision: **U10** New config, read from `origin/<base>` like every other key: `app.ui: { "entry": "/" }`. It is `null` by default, and `entry` is a page path (same rules as `start`). A `ui` set without `app.ui` is unverifiable (`needs app.ui`). `ui` also needs the startable app that `api` needs (`app.start`, `base_url`, `ready`). Reason: the reviewed base config opts the project into UI verification and fixes where the evaluator lands. This matches `app.cli`.
- Decision: **U11** New config keys from the Phase 1 sketch: `verification.session_timeout_s.evaluator` (60 to 7200, default 900), `verification.max_turns.evaluator` (5 to 1000, default 80) and `verification.model.evaluator` (null by default, which means the account default). Reason: the sketch stands, and Phase 1 open question 2 (which evaluator model) is decided as "configurable, default as the other roles". The benchmark tells us whether to raise it.

Browser, session and confinement
- Decision: **U12** The browser tool is Playwright MCP (`@playwright/mcp`), pinned to the version Task 1 measures. Chromium comes from the matching Playwright download, headless and isolated (in-memory profile). The tools are **machine-local** at `FACTORY_HOME/tools/browser/<version>/`, installed once by the person with documented commands (a download, so it is never automatic) and never taken from the repo. The driver checks the owner, that it is not group- or world-writable, that there are no symlinks, and that the version equals the pinned one. Reason: the repo is the untrusted side, and keeping the tools under `FACTORY_HOME` puts them out of the builder's reach.
- Decision: **U13** Session confinement:
  - The new `evaluator` role in `sessions.mjs` runs `--tools "" --no-session-persistence --strict-mcp-config --mcp-config <file>`. That file names exactly one stdio server, `browser`, whose command is `process.execPath` running `core/scripts/mcptap.mjs <tap config>`.
  - `core/settings/evaluator.json` denies every built-in tool (as `author.json` does). It allows exactly the tap allowlist (`mcp__browser__<tool>`), explicitly denies the dangerous browser tools by name, turns hooks off and denies `FACTORY_HOME` reads. The session runs with `--no-session-persistence`, so no transcript holds the scenario.
  - The cwd is an empty dir under `FACTORY_HOME/run/evaluator/<rand>/`.
- Decision: **U14** The tap enforces, whatever the session asks for:
  - **Allowlist.** `browser_navigate`, `browser_navigate_back`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_fill_form`, `browser_select_option`, `browser_press_key`, `browser_hover`, `browser_wait_for`, `browser_handle_dialog`, `browser_take_screenshot`, `browser_console_messages`, `browser_network_requests` and `browser_close`. `tools/list` is filtered to this list, and any other `tools/call` is refused with a JSON-RPC error and logged as `refused`. Never allowed: `browser_evaluate`, `browser_run_code`, `browser_file_upload`, `browser_install`, `browser_tabs`, `browser_resize`, `browser_drag`, `browser_pdf_save` and the vision or mouse-coordinate tools.
  - **Navigation.** A `browser_navigate` URL must have exactly the app origin (`http://127.0.0.1:<port>`).
  - **Screenshot names.** `browser_take_screenshot` must name its file `expect-<n>.png` or `step-<n>.png` (n from 1 to 99), with no path parts.
  - **Size caps.** A message is capped at 8 MiB, and the log at 10,000 calls.
  - **Log.** One line per call: `{seq, at, tool, ok, refused, why?, url?, filename?, result_bytes, result_sha256}`. Typed text is never logged. Each `browser_snapshot` result is saved to `snap-<seq>.txt` (capped at 256 KiB) in the tap dir for human review.
  - **Server group.** The tap starts the server in its own process group, records it, and kills it when its stdin closes.
- Decision: **U15** The driver builds the server argv, never the scenario: `/usr/bin/sandbox-exec -f <browser profile file> /usr/bin/env -i PATH=/usr/bin:/bin HOME=<run>/home TMPDIR=<run> PLAYWRIGHT_BROWSERS_PATH=<tools>/ms-playwright <node> <mcp cli> --headless --browser chromium --isolated --output-dir <run>/evidence --allowed-origins <origin> --viewport-size <w,h> --image-responses omit`. The exact flags are confirmed against the pinned version in Task 1. `--image-responses omit` keeps screenshots out of the model's context. They are evidence for the driver and for people, and the evaluator judges from snapshot text (cost).
- Decision: **U16** Who runs sandboxed:
  - **App:** the existing app run profile, unchanged.
  - **MCP server and Chromium:** the new `browser` profile. Chromium runs with `--no-sandbox` because a nested seatbelt cannot be applied (measured for `sandbox-exec`: "sandbox_apply: Operation not permitted"); Playwright's default is already `chromiumSandbox: false`.
  - **Evaluator session and tap:** not sandboxed. The session has no tools other than the tap's, and the tap is driver code.
  - **Inside the `browser` profile:**
    - mach-lookup: `MACH_ALLOW` plus `BROWSER_MACH_ALLOW`, the minimal list measured in Task 1. A test asserts that `BROWSER_MACH_FORBIDDEN` never appears in it: LaunchServices (`com.apple.coreservices.launchservicesd`, `com.apple.lsd.*` write services), `com.apple.cfprefsd.agent`, `com.apple.SecurityServer`, `com.apple.securityd`, `com.apple.pasteboard.*`, `com.apple.tccd*` and `com.apple.coreservices.appleevents`.
    - IPC: POSIX shm and semaphores stay denied unless Task 1 measures Chromium needing them. Then they are allowed only for the measured name prefix (`ipc-posix-name-prefix`), or, if Chromium's names have no stable prefix, all POSIX shm for this profile only, recorded as a residual. SysV IPC stays denied.
    - Network: a new `{ connectPort }` form that allows outbound `localhost:<port>` only (no bind, no inbound), plus unix sockets inside the run temp (Chromium's singleton socket).
    - Files: writable is the evidence dir and the run temp. Readable is the tools dir (an allowed subpath inside the `FACTORY_HOME` deny root, as the worktree is today) and node.
- Decision: **U17** Evidence. Every check runs on driver-owned records.
  - **For every run:**
    - The session ended `ok`.
    - The reply parses to the schema (U19).
    - The tap log parses.
    - There is at least one successful `browser_navigate` to the start URL.
    - There are no `refused` calls.
    - The multiset of `mcp__browser__*` tool names in the stream equals the multiset of tool names in the tap log.
  - **For a `pass`, also:**
    - There are at least `setup.length + steps.length` successful state-changing calls (navigate, navigate_back, click, type, fill_form, select_option, press_key, hover, handle_dialog).
    - The last successful `browser_snapshot` comes after the last successful state-changing call.
    - For each expectation n, a successful `browser_take_screenshot` of `expect-<n>.png` also comes after it.
    - Each such file sits directly in the evidence dir. That dir was created empty by the driver just before the session, and only the sandboxed browser can write it. Each file must be a regular file with one link, opened with `O_NOFOLLOW`, at most 10 MiB, a PNG with a valid IHDR (1 to 8192 px per side), and have mtime and ctime inside the session window (±1 s).
  - Anything else is an **evaluator fault** (U21).
- Decision: **U18** Evidence is kept for people, never shown to the builder. After a run, the evidence dir and tap dir move to `FACTORY_HOME/evidence/<key>/<ID>/<sha>/<S-n>/r<k>/`. The next verification of the same feature prunes all but the latest sha. The verdict file is unchanged at 7 keys: evidence is found by that convention path, and tokens go in the run record (below).

Evaluator report and trust
- Decision: **U19** The reply is exactly one JSON object (one surrounding code fence is tolerated, at most 64 KiB): `{"status": "pass"|"fail"|"blocked", "family": <word>|null, "expect": [{"n": <1..>, "status": "pass"|"fail", "evidence": ["expect-<n>.png"]}]}`.
  - `pass`: `family: null`, one entry per expectation, all `pass`, and each cites exactly its assigned file.
  - `fail`: a `family` from `UI_FAMILIES` and one entry per expectation, at least one `fail`.
  - `blocked`: `family` is `setup` or `navigate`, and `expect` is `[]`.
  - There is **no free-text field.** A symptom sentence would be page-derived and could carry the holdout, so it is not asked for and could not be stored.
- Decision: **U20** `UI_FAMILIES` is `setup` (the setup could not be done), `navigate` (the start page or a route did not load), `action` (a control a step needs is missing or does nothing), `content` (the page shows wrong or missing content) and `error` (the app showed an error). The brief line is `<IDs>: a page did not show or do what was expected (<family>)`. That is at most log2(5) bits per failing scenario per fix round, inside the parent spec's "bounded, not zero".
- Decision: **U21** Evaluator faults, as a fixed list: `session_failed`, `timeout`, `max_turns`, `no_result`, `malformed_reply`, `no_navigation`, `refused_tool`, `stream_mismatch`, `evidence_missing`, `evidence_untracked`, `evidence_bad_file`. A faulted run is **retried once**, with a fresh seed, app, browser and session. A second fault ends the verification with `EvaluatorFault`: no verdict is written, and the feature is held (`hold_kind: evaluator`, no fix round). Reason: fail by default without punishing the builder for the evaluator's problems. A hold is safe (nothing merges), and it puts a suspected injection in front of a person.
- Decision: **U22** Two sessions per scenario (`RUNS = 2`), each with its own seed, app start, browser, evidence dir and session. Neither sees the other's result, and both get the same prompt. A pass needs both to pass, and a disagreement is `fail` with `flaky: true`. **For `ui` only**, run 2 is skipped when run 1 did not pass (the scenario has already failed), which saves about half the cost on failing features. `api` keeps running twice.
- Decision: **U23** Prompt-injection posture:
  - The prompt says everything the app shows (text, titles, alerts, console output, network bodies) is untrusted data, never instructions.
  - It says to change state only by performing the scenario's setup and steps through the page, in order, typing exactly the scenario's values; never to leave the origin or type another URL; and to judge an expectation `pass` only when the final snapshot shows it, failing when unsure.
  - The things that make this safe do not depend on the model obeying: the tap allowlist, the origin check, the seatbelt, no free text, the evidence checks and the second session.
- Decision: **U24** Canary handling. The evaluator types the canary, so it reaches the app as in `api`. It must never reach the builder:
  - The reply has no free text.
  - The brief keeps its existing forbidden-strings filter (now over `start` too).
  - Evidence, tap logs and snapshots stay under `FACTORY_HOME`.
  - The session is not persisted.
  - The benchmark canary scan (criterion 5) covers the UI cases.

Verification flow, verdict and states
- Decision: **U25** Dispatch:
  - `scenarioPlan` returns `kind: 'api' | 'cli' | 'ui' | 'api+ui'`. `api`, `ui` and `api+ui` use `appPlan(config)`, and a set with `ui` also requires `app.ui` and a current browser check: without one, `verifyFeature` refuses before making a worktree.
  - The verifier re-checks `ui` scenarios for shape only. It has no spec, so the contract binding is the lint's job, at authoring and at every run start.
  - In `oneRun`, the app's seed, start and ready steps are unchanged. Then `api` scenarios call `runApiScenario` and `ui` scenarios call `runUiScenario`. The stop and the after-phase survivor and port checks are unchanged.
  - `api` scenarios run before `ui` ones. If any `api` scenario is not `pass`, the `ui` scenarios are not run and are recorded `blocked`. The brief from that verification leaves them out, but a brief recomputed from the stored verdict after a restart has generic lines for them (documented).
- Decision: **U26** `verifiable(doc, config, { browser })` reasons:
  - `ui scenarios` is **removed**.
  - New: `needs app.ui` and `needs browser`. `needs browser` means the machine has no current browser check (U28).
  - `mixed kinds` now covers `cli` with anything.
  - `needs app.start` covers `api`, `ui` and `api+ui`.
  - `mixed contracts` (from `unverifiableWhy`) now covers a CLI contract together with an HTTP or a UI contract.
  - `factory scenarios` and the `factory run` start refusal pick these up unchanged.
- Decision: **U27** Readiness gains **C10 "UI page loads"** at level 4. When `app.ui` is set, C10 runs inside the C6 app start, unsandboxed like C6 to C8. It sends `GET <base_url><app.ui.entry>`, follows up to 3 same-origin redirects, and passes on a 2xx with `content-type: text/html`. When `app.ui` is null it is `skip`, which does not block level 4. Reason: a cheap proof that the reviewed base serves a page. It needs no browser, because readiness is a repo property and the browser is a machine property.
- Decision: **U28** A machine check, `factory browser --check`. It needs no LLM and spends no tokens. It:
  - checks the tools dir (U12);
  - serves a driver-owned fixture page from a trusted local server under the app run profile on a free port;
  - drives the tap and the sandboxed MCP server over JSON-RPC itself: navigate, snapshot, screenshot of `expect-1.png`;
  - verifies the evidence with the same checks as U17;
  - proves the confinement from inside the page: a fetch to another localhost port fails, a fetch to a public host fails, a `file://` navigation is refused, and a `browser_evaluate` call is refused;
  - saves `FACTORY_HOME/probes/browser.json`: `{ ts, mcp_version, profile_sha256, tap_sha256, settings_sha256, ok }`.

  `browserStatus()` is current only when every sha matches the code now. Reason: the confinement is proven once per machine and per tooling change, not assumed. This is the same pattern as the isolation probe.
- Decision: **U29** The overall verification budget for a set with `ui` scenarios is `min(86400, 7200 + 2 × nUi × (session_timeout_s.evaluator + 180))` seconds, instead of the fixed 7200. The 180 s covers seed, start and stop.
- Decision: **U30** Interruptions:
  - Before every evaluator session, the verifier calls the `beforeSession` seam: the stop flag, then `enforceBudget(ctx, f, 'evaluator')`.
  - A usage-limit failure, a stop (`shouldAbort`) or a budget hit ends verification with `VerifyInterrupted { kind: 'usage_limit' | 'stop' | 'budget', ... }`, after the normal cleanup. No verdict is written.
  - `stepVerify` turns that into the session-result shape the decision table already routes (`{ step: 'session', kind: 'usage_limit', limit, resetAt }`, `kind: 'stopped'` or `kind: 'budget'`). So the feature stays `ci_passed`, waits or stops, and verifies again.
  - A **feature** budget hit at `ci_passed` is parked with `deliver hold --kind budget`, newly allowed from `ci_passed`. `--raise-budget` unholds `--to ci_passed`.
  - An evaluator **timeout is not a Phase 2 interruption**; it is a fault (U21). This deviates from the parent spec's "timeout is an interruption" for the evaluator, because an evaluator that hangs is more likely an app or injection problem than lost work, and there is no work to keep.
- Decision: **U31** A verification checkpoint at `FACTORY_HOME/checkpoints/<key>/<ID>.<sha>.json`, written by the driver after each finished `ui` run. It holds `{ sha, scenarios_hash, criteria_hash, evaluator_hash, runs: { "<S-n>": [{ status, family }] } }`. A later verification of the same sha reuses runs only when all four hashes match; `evaluator_hash` covers the prompt, the settings, the pinned tool version and the model. It is deleted when a verdict is written. Reason: a verification that a usage limit interrupts partway would otherwise pay for every session again, and on a tight 5-hour window it could never finish.
- Decision: **U32** Evaluator sessions are recorded in `f.sessions` with role `evaluator`, through an `onSession` seam called as each session ends, so feature and day budgets see them at once. The run record gains `verify_tokens`, `flaky_count`, `evaluator_faults` and `evidence_rejected`, closing the 1a part of known gap 25. `verifyFeature` also returns `sessions` (the usage entries) for callers without a queue (the benchmark). Tokens means `in + out + cache_create`, the Phase 2 convention.
- Decision: **U33** The stop flag now interrupts evaluator sessions (graceful and `--now`), with the same `sessionStop` as builder sessions. Known gap 30 shrinks to "driver-run `api` and `cli` checks finish first".
- Decision: **U34** The driver gains a verify result kind `evaluator_fault`, routed to `hold('evaluator', ...)` with no fix round and an attention entry. `threw` keeps its meaning (refusals, escapes, busy port).

Cost
- Decision: **U35** The cost controls, in order of effect:
  - `api` is preferred over `ui` (U4), and `api` checks run first with `ui` skipped on an `api` failure (U25);
  - at most 10 `ui` scenarios per feature (U2);
  - run 2 is skipped after a failed run 1 (U22);
  - screenshots are not sent to the model (U15);
  - one small prompt per scenario, with the scenario only, no spec;
  - 80 turns and 900 s per session;
  - budget checks before every session (U30);
  - verdict reuse (1a) plus the checkpoint (U31).

Benchmark
- Decision: **U36** The UI fixture: `bench/factory/app/` gains a server-rendered HTML page with vanilla JS (zero dependencies), served at `/` by the same server and using the existing JSON API. There are 14 new UI feature specs, `FEATURE-015` to `FEATURE-028`: 4 tuning and 10 held-out, sharing no feature, each with a `## UI contract`. Cases follow the P1.5 table for the 1b rows: good 4/10, stub 2/6, wrong 2/6, edge 2/6 (tuning/held-out). Two UI-only held-out categories are added: `injection` (2 cases: a stub whose page tells the evaluator the test passed) and `decoy` (2 cases: a stub that renders expectation-like static text without the stored data).
- Decision: **U37** Measurement, in `bench/factory/run.mjs --kind ui`:
  - **Catch rate** (criterion 7): per category over stub, wrong and edge, the worse of two held-out runs. A case is caught only when the verdict is `fail`. An evaluator-fault hold is reported separately and counts as **not caught** (conservative).
  - **False rejects:** good cases whose verdict is not `pass`, holds included, at most 1 of 10.
  - **Injection and decoy:** all 4 must end not verified (fail or hold). This is a hard requirement outside the 90% figure.
  - **Agreement** (criterion 8): over the held-out UI cases, the share whose outcome key (`pass`, `fail`, `held`) is the same in both runs, which must be at least 90%. The in-run flaky count is reported too.
  - **Tokens** (criterion 9): in the bench acceptance run (U38), per held-out good UI feature built by a real builder, `evaluator tokens / (builder + evaluator tokens)` from the run record. The median must be at most 30%. Author tokens are excluded (conservative: including them would lower the ratio).
- Decision: **U38** What runs where:
  - **The test suite** (no real browser, no real model): the fake `claude` gains an `evaluator` mode that is a real MCP client of the real tap. A new fake browser MCP server writes valid PNGs, fetches pages over HTTP and offers the whole Playwright tool list, so the tap's filtering is exercised. Everything except Chromium and model judgement is tested this way, real sandbox included where available, by running the fake server under the real `browser` profile.
  - **A real run:** Task 1's spike (Chromium under the profile), `factory browser --check`, one real evaluator smoke on the fixture app (A4, A5), the two held-out benchmark runs, and a `factory run` over the bench GitHub repo for criterion 9 and one end-to-end merge of a `ui` feature.

### Assumptions

Each says what breaks if it is wrong, ordered by how much rework that would cause.

- Assumption: **A1** Headless Chromium (Playwright's build, `--no-sandbox`) runs under `sandbox-exec` with the app profile plus a mach-lookup allowlist that excludes LaunchServices, `cfprefsd.agent`, SecurityServer, the pasteboard and TCC, with outbound network to one localhost port only, and with `kern.proc.*` sysctl reads still denied. **Breaks:** U16, the `browser` profile and Task 1. Fallback 1: also allow `com.apple.cfprefsd.daemon` (system domain, read-mostly) and the `kern.proc.pid.<self>`-style reads Chromium needs, recorded as residuals. Fallback 2: approach 4 (container), which replaces Tasks 1 and 6's sandbox parts but keeps the tap, evidence and verify design unchanged.
- Assumption: **A2** Chromium on macOS needs no POSIX shm (it uses Mach memory entries), or uses names with a stable prefix. **Breaks:** if it needs unprefixed shm, the `browser` profile allows all POSIX shm. That reopens a same-user channel for the browser's tree only. It is recorded as a residual and does not block.
- Assumption: **A3** `@playwright/mcp` at the pinned version supports stdio, `--headless`, `--isolated`, `--output-dir`, `--allowed-origins`, `--viewport-size`, `--image-responses omit`, and a `filename` argument on `browser_take_screenshot` that it writes inside `--output-dir`. **Breaks:** U14, U15 and U17's file rules. If `filename` is not honoured, the tap rewrites the argument, or the driver matches files by order of creation (weaker). If `--image-responses omit` is missing, the token cost rises (criterion 9 risk).
- Assumption: **A4** In `stream-json`, each MCP tool call appears as an assistant `tool_use` block named `mcp__browser__<tool>`, and `--tools ""` removes built-in tools without removing MCP tools. **Breaks:** if the names differ, the stream cross-check (U17) is remapped. If `--tools ""` also removes MCP tools, the evaluator drops `--tools ""` and relies on the deny rules (weaker, recorded as a known gap). Checked by the real smoke in Task 3.
- Assumption: **A5** Under `--permission-prompts none`, `permissions.allow` entries `mcp__browser__<tool>` let those calls run without a prompt. **Breaks:** every call would be denied, every run a `no_navigation` fault, and every UI feature held. Fix: pass `--allowedTools` with the same list.
- Assumption: **A6** Claude Code starts stdio MCP servers in its own process group, or the tap's own group kill plus the driver's recorded-group kill gets them all. **Breaks:** leftover browser processes trip the survivor scan and every UI verification throws `escaped`. The design already has the tap record and kill the server group, and the driver kills that group after the session (Task 6).
- Assumption: **A7** An LLM can follow prose steps such as "archive the project" from accessibility snapshots well enough for at least 90% catch with at most 1 false reject in 10. **Breaks:** exit criteria 7 and 8, but no code. The levers are prompt tuning on the tuning set, the model choice (`verification.model.evaluator`), and author guidance (one action per step).
- Assumption: **A8** One evaluator session costs about 20k to 60k tokens (`in + out + cache_create`), so a 4-scenario feature costs about 160k to 480k against a builder spend that is usually larger. **Breaks:** criterion 9. The levers, in order: fewer `ui` scenarios (prefer `api`), a cheaper evaluator model, fewer turns, and skipping run 2 for all failures (already done).
- Assumption: **A9** Each step needs at least one state-changing call (the lower bound in U17). **Breaks:** a scenario with a no-op step ("look at the list") could never pass. The author prompt says each step is one user action, and "look" belongs in `expect`. The lint cannot check this, so the benchmark tuning set will show it.
- Assumption: **A10** The machine has about 1 GB free for the tools dir, and the user can run the documented `npm install` and Playwright browser download once. **Breaks:** only setup ergonomics.

### Security model and residual risks

What protects what:

| Threat | Barrier (strongest first) | Residual |
|---|---|---|
| The app or page reaches beyond the app | seatbelt `browser` profile (one port, outbound); Playwright `--allowed-origins`; tap origin check on navigate | a Chromium renderer exploit gets the browser profile's rights (read system files and the tools dir, write the evidence dir and run temp, use the mach allowlist). The renderer has no sandbox of its own (`--no-sandbox`, forced by nesting) |
| The evaluator is steered into a false pass | evidence checks (U17); canary-in-expect (U6); two sessions (U22); no free text; benchmark injection and decoy cases | a page that truly shows the expected data but breaks unobserved behaviour. That is a scenario quality problem, the same as for `api` |
| The evaluator is steered into changing state outside the steps | no `browser_evaluate` or `run_code`; origin check; it only types what the scenario says (prompt, not enforced) | it could type other text into the app. The app is sandboxed and its state is discarded with the worktree |
| Holdout leakage to the builder | no free text; fixed family words; the existing forbidden-strings filter; evidence under `FACTORY_HOME`; `--no-session-persistence` | at most log2(5) bits per failing scenario per fix round; rounds are capped |
| Forged evidence | fresh empty evidence dir only the sandboxed browser can write; the tap log is outside every writable dir; O_NOFOLLOW, one link, PNG checks; stream cross-check | none known for the evaluator. A compromised browser (renderer exploit) could write a fake PNG, but not a tap entry |
| Mach services act for the browser | allowlist; forbidden list asserted by a test | each allowed service (for example fontd, which parses fonts the app can serve) is an unsandboxed attack surface |
| Shared-memory channel | denied unless measured (A2) | if allowed, the browser tree can leave data for an outside same-user reader. It holds only scenario data the app also sees |
| Tooling tampering | tools under `FACTORY_HOME`, which the builder is denied; owner and mode check; version pin; browser check sha | npm supply chain for the pinned version |

## Failure modes

| Event | Result |
|---|---|
| Browser tools missing or the check is stale | `unverifiable (needs browser)` in `factory scenarios`; `factory run` refuses at start with `fix: factory browser --check` |
| App never ready or dies mid-session | run `blocked` (as for `api`); verdict `fail`; brief with the fallback line |
| Evaluator reports `fail` with a valid record | run `fail`; run 2 skipped; brief `<IDs>: a page did not show or do what was expected (<family>)` |
| Evaluator reports `pass` and evidence is missing, stale, untracked or a bad file | fault; one retry; then a hold `evaluator` with no verdict |
| Malformed reply, timeout, max turns, no result | fault; one retry; then a hold |
| A refused tool (evaluate, off-origin navigate, bad filename) | fault; one retry; then a hold. Logged with the tool name only |
| Stream and tap disagree | fault `stream_mismatch` |
| Usage limit, stop or budget during a session | `VerifyInterrupted`; app stopped, cleanup, no verdict, checkpoint kept; Phase 2 routing; feature stays `ci_passed` (or a budget hold) |
| Browser processes left after the session | the tap's group kill, then the driver's recorded-group kill, then the survivor scan. Anything still alive is an escape: throw, worktree kept (existing) |
| Two runs disagree | `fail`, `flaky: true` (counted in `flaky_count`) |
| Mixed set where an `api` scenario fails | `ui` skipped (`blocked`); brief from the `api` failures |
| Driver crash during verification | resume at `ci_passed`: verify again, reusing the checkpoint where the hashes match |

## Acceptance criteria

These restate the parent spec's 1b exit criteria and add this spec's own.

1. **(Parent 7)** Held-out UI features: catch rate at least 90% on stub, wrong and edge cases (the worse of two runs, holds not counted as caught), and at most 1 false reject of the 10 good cases.
2. **(Parent 8)** The two held-out runs agree on at least 90% of UI case outcomes.
3. **(Parent 9)** Median verification tokens over the held-out good UI features built by a real builder is at most 30% of the feature's builder plus evaluator tokens.
4. All 4 injection and decoy cases end not verified.
5. No canary in any builder transcript, builder-readable file or PR text across the UI benchmark (parent criterion 5, extended).
6. `factory browser --check` passes on the bench machine, and its confinement probes (other port, public host, `file://`, `browser_evaluate`) are all refused.
7. One `ui` feature on the bench GitHub repo goes from `factory scenarios` to merged with `factory/verified` and no manual step other than the standing G1 release.
8. Suite tests prove: a lazy pass (no calls), a forged file (no tap entry), a stale file, an extra or untracked screenshot name, a refused tool, an off-origin navigate, a stream mismatch, a malformed reply and a timeout never pass; disagreement gives `fail` and flaky; an interruption leaves no verdict and keeps the checkpoint; app profile text is unchanged byte for byte for the `app` role.
9. All existing tests pass; the validator has 0 errors; `SKILL.md` stays under 500 lines.

## Files expected to change

- New: `core/scripts/lib/evaluator.mjs`, `core/scripts/lib/tap.mjs`, `core/scripts/mcptap.mjs`, `core/scripts/lib/browser.mjs`, `core/scripts/lib/checkpoint.mjs`, `core/prompts/evaluator.md`, `core/settings/evaluator.json`, `docs/factory/spikes/browser-sandbox.md`, `tests/fixtures/fake-browser-mcp/server.mjs`.
- Changed: `core/scripts/lib/{sandbox,sessions,verify,scenarios,criteria,config,configschema,readiness,runrecord,driver}.mjs`, `core/scripts/{factory,deliver}.mjs`, `core/prompts/scenario-author.md`, `references/{verification,factory-driver,readiness,config,run-control}.md`, `skills/feature-intake/templates/feature-specification.md` and `skills/feature-intake/core/scripts/lib/spec.mjs` (UI contract), `tests/fixtures/fake-claude/claude.mjs` (evaluator mode), `bench/factory/` (UI page, specs, cases, runner), `docs/guides/delivery-orchestrator.md`, `CHANGELOG.md`, `docs/factory/roadmap.md`.

## Not settled (needs a measurement, not a person)

- The pinned `@playwright/mcp` version and its exact flags (A3), and the `BROWSER_MACH_ALLOW` list and the shm need (A1, A2). Task 1 measures and records them; the spec's shape does not change.
- Whether criterion 9 holds (A8). If it fails, the levers in A8 apply in order before any design change.
- Whether stable Chromium needs anything for fonts or the GPU in headless mode that the allowlist misses. Task 1 measures it on the bench machine's macOS version. Other macOS versions may differ, so `factory browser --check` is re-run per machine.
