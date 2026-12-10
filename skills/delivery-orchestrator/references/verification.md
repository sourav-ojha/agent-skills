# Verification gate (factory Phases 1a and 1b)

A feature merges only when hidden scenarios the builder never saw pass against its running app, on the exact commit being merged. Phase 1a covers API scenarios and CLI scenarios ([below](#cli-scenarios)); UI scenarios (Phase 1b) run through the UI evaluator: two checked browser sessions per scenario, inside the same app run phase ([below](#ui-scenarios-phase-1b); spec: `docs/factory/specs/phase-1b-ui-evaluator.md`). **The UI path is built and tested against a fake `claude` and a fake browser server only: no real browser tool is pinned, so every `ui` set reads `unverifiable (needs browser)` today** (status table in the UI section). The driver that runs all of this: [factory-driver.md](factory-driver.md). Spec: `docs/factory/specs/phase-1-verification-gate.md` in this repository.

Code: `core/scripts/lib/scenarios.mjs` (format, lint, approval), `core/scripts/lib/criteria.mjs` (criteria hash), `core/scripts/lib/verify.mjs` (verification run, symptom brief, `factory/verified`), `core/scripts/lib/apicheck.mjs` (API checks), `core/scripts/lib/clicheck.mjs` (CLI checks), `core/scripts/lib/evaluator.mjs` (UI evaluator: run, reply, evidence and content checks), `core/scripts/lib/tap.mjs` and `core/scripts/mcptap.mjs` (the MCP tap), `core/scripts/lib/browser.mjs` (browser tools, manifest, `factory browser --check`), `core/scripts/lib/verdict.mjs`, `core/scripts/lib/antigaming.mjs` (G1-G5), `core/scripts/lib/sandbox.mjs` (untrusted-code sandbox).

## Trust model

| Process | Trusted | Reads | Writes | Network |
|---|---|---|---|---|
| Driver (`factory run`, `deliver` as its subprocess; plain Node) | yes | what it needs | `FACTORY_HOME`, the driver clone, GitHub via `gh` | GitHub |
| LLM sessions: builder, scenario author, UI evaluator | no | per role ([factory-driver.md](factory-driver.md#roles-and-sessions)) | per role | builder and author: none; evaluator: the model API only, and its only tools are the browser ones, through the tap |
| Browser server and Chromium (the evaluator's tools) | no (they render untrusted pages) | the pinned tools dir, system libraries, node | their own browser run temp | outbound `localhost:<app port>` only, under the `browser` seatbelt profile |
| Feature-branch code (the app, `app.setup`/`seed`/`start`/`stop`, build scripts) | no | its worktree, toolchains | its worktree and a per-run temp dir | setup: TCP 80/443 to any host; run: the app port on localhost only |

Rules the code enforces:
- Feature-branch code runs only inside `sandbox-exec` (macOS). No sandbox, no verification: there is no unsandboxed fallback.
- Policy comes from `.product/delivery.json` on `origin/<base>`, read with gitSafe. App commands come from that base config, never from the branch; the env example is read from the base ref, not the worktree.
- The driver's own git calls (factory.mjs, verification, anti-gaming) use gitSafe: neutralising `-c` flags (no hooks, fsmonitor, credential helper, pager, editor, gpg, ext/file transport, commit-graph), a repository-config allowlist, and a worktree walk that refuses nested `.git` entries, gitlinks and `.gitmodules`. **`deliver`'s own git is plain git** with the driver's environment; what protects it is the driver-clone preflight that runs before every `deliver` call ([factory-driver.md](factory-driver.md#layout)), plus gitSafe in `deliver merge`'s gate and changed-file list.

Design rule (not enforced by the code alone):
- The builder is meant never to see scenarios, verdicts or the canary. The driver gives it only criterion IDs and one fixed sentence (symptom brief), and keeps scenarios and verdicts under `FACTORY_HOME`, which the builder session's deny rules and sandbox are meant to keep out of reach. Whether those rules block every route is unverified: see [factory-driver.md known gaps](factory-driver.md#known-gaps) 1-6.

## Hidden scenarios

### Authoring: `factory scenarios`

`node <skill-dir>/core/scripts/factory.mjs scenarios [--only IDS] [--dir D] [--base B]` (details in [factory-driver.md](factory-driver.md#commands)). For each spec on `origin/<base>` with `status: ready` and `delivery` not `complete` (or each `--only` id), it:
1. extracts the criteria (`AC-n`, `EC-n`, `ER-n`) and the HTTP contract from the base spec, never the working tree;
2. skips a feature whose stored scenarios are current (reports "current and approved" or "awaiting approval");
3. otherwise runs one author session with `core/prompts/scenario-author.md`, a fresh canary and the extracted items as data;
4. accepts the reply only if it is exactly one JSON object `{"scenarios": [...]}` (one surrounding code fence tolerated, at most 1 MiB), lints it, and stores it.

Output is IDs, counts and lint problems only (problems name scenario IDs or indexes, never scenario text).

### File

`FACTORY_HOME/scenarios/<owner>__<repo>/<FEATURE-ID>.json`:

| Field | Meaning |
|---|---|
| `feature` | the feature id |
| `criteria_hash` | `sha256:` of the canonical base spec (below) |
| `canary` | `fx-` + 6 hex; must appear in some scenario's data |
| `scenarios` | `[{ id: "S-<n>", covers: [criterion IDs], kind: "api" \| "ui", ... }]` |
| `approved` | `{ by, at, scenarios_hash }`; not part of `scenarios_hash` |

API scenario: `setup` (optional array of requests), `request` `{ method, path, headers?, body? }`, `assert` (array). UI scenario: `start?`, `viewport?`, `setup?`, `steps`, `expect` ([UI scenarios](#ui-scenarios-phase-1b)).

### Lint (`lintScenarios`)

Refused unless all hold:
- the base spec's criteria extract without errors and `criteria_hash` equals the current hash;
- the canary is well formed and appears in at least one scenario's `setup`, `request`, `steps` or `expect`;
- every `AC-n`, `EC-n`, `ER-n` is covered by 1 to 3 scenarios; no `covers` entry names an unknown or malformed ID;
- IDs are `S-<n>` and unique; `kind` is `api` or `ui`;
- an API scenario has `request` and a non-empty `assert`, its request and every setup request match an endpoint of the spec's HTTP contract (method and path, `{param}` segments match one non-empty segment without encoded `.`, `/` or `\`), every assertion is a recognised shape, **at least one assertion is `{ "status": <int> }`**, and no request or setup request uses a refused header or a body on `GET`/`HEAD` (below).

Assertion shapes: `{ status: 100-599 }`; `{ header, equals | matches }`; `{ json_path, equals | contains | not_contains | count | matches }`. An empty `contains` or `matches` is refused (vacuous).

### Approval and binding

`verification.scenario_approval`: `auto` stores the doc approved by `auto`; `human` stores it unapproved until `factory scenarios --approve ID --by NAME` (name: 1-64 of `A-Za-z0-9_.@-`). `--approve` re-lints first and approves only current scenarios; `--by auto` is refused. The mode is also enforced where the doc is used (`factory run`, verification, `deliver merge`'s gate): under `human`, a doc approved by `auto` is not approved.

`approved` is never trusted alone. At `factory run` start, on resume, and before each verification, the stored doc is **re-linted against the criteria on `origin/<base>` now**, and the approval must carry the doc's current `scenarios_hash` (`isCurrentApproved`). A base spec edit changes `criteria_hash`; any scenario edit changes `scenarios_hash`; either makes the feature refused until re-authored or re-approved.

### Rules for scenario authors

These follow from the lint and the checker (`apicheck.mjs`); the author prompt states the ones an author controls.
- **Every API scenario needs a status assertion.** An error response must not pass on body assertions alone.
- **Strict resolve.** `not_contains` and `count` fail when the `json_path` does not resolve on every step: a missing key, an out-of-range index, or `[*]` over a non-container. On a mixed array (some items lack the key) `$.items[*].name` does not resolve, so the assertion fails. `[*]` over an empty array resolves. `count` without `[*]` on a path that resolves to one array counts its items.
- Paths: `$`, `.key` (`[A-Za-z0-9_-]+`, not `__proto__`/`constructor`/`prototype`), `[n]`, `[*]`; at most 256 characters and 32 segments.
- `matches`: at most 256 characters, no flags, run in a worker with a 500 ms limit (a timeout makes the scenario `blocked`); subjects over 64 KiB fail.
- Requests, **refused by the lint**: the headers `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Upgrade`, `TE`, `Trailer`, `Keep-Alive`, `Expect`, `Proxy-Authorization`, `Proxy-Connection`, `HTTP2-Settings`, any `proxy-*` or `sec-*` header (any case), and a body on `GET` or `HEAD`, in the request or a setup request.
- Requests, **blocked at run time** (the scenario is `blocked`, so the verdict fails; the lint does not catch these): a method that is not exactly upper-case `GET POST PUT PATCH DELETE HEAD OPTIONS`; a path that is not relative printable ASCII or has `//`, `\` or `#`; header names that are not tokens or values with control characters; more than 32 headers, 20 setup requests or 100 assertions; a body over 256 KiB; **a setup request answered with a status outside 2xx**. Redirects are not followed (the 3xx is the response).
- **The app must listen on 127.0.0.1.** Requests go to `http://127.0.0.1:<port>` even when `app.base_url` says `localhost` (so a process on `::1` cannot answer), and the `Host` header is therefore `127.0.0.1:<port>`. The app gets `HOST=127.0.0.1` and `PORT=<port>`.
- Each scenario has a 10 s budget for all its requests, body reads and regexes; bodies over 1 MiB are abandoned.

## CLI scenarios

A `cli` scenario runs the project's command-line program with arguments the author chose and checks its exit code, output and the files it wrote. It runs inside the same verifier as `api` scenarios: the same worktree, sandbox, two runs, survivor and escape checks, verdict file, `factory/verified` status and merge gate.

### Config and contract

- **`app.cli`** in `.product/delivery.json` on the base branch fixes the program: `{ "command": ["node", "./src/cli.ts"], "timeout_s": 30 }`. `command` is 1 to 10 elements, no shell string, no absolute path, no `..` segment. An element starting with `./` is resolved inside the verification worktree (the PR's code runs, the base config picks the entry point); a symlink that leaves the worktree is refused. `timeout_s` is 1 to 120 (default 30) per invocation. A CLI set needs only `app.cli` (and optionally `app.setup`, `app.env_example`): no `app.start`, `base_url` or `ready`, and a configured `app.seed` is ignored.
- **`## CLI contract`** in the spec lists one backticked command pattern per bullet, like the HTTP contract (`` `seo about` ``, `` `seo about --json` ``, `` `seo init <dir>` ``). The first word is a display name and is ignored when matching. `<name>` stands for exactly one non-empty argument; a trailing `...` allows more arguments. Every scenario's `run.args` and every `setup.runs[].args` must match one pattern word for word. The section is part of the criteria hash, so editing it invalidates stored scenarios.

### Scenario shape

```json
{ "id": "S-1", "covers": ["AC-1"], "kind": "cli",
  "setup": { "files": [{ "path": "sites/x.yaml", "text": "..." }], "runs": [{ "args": ["init"] }] },
  "run": { "args": ["about", "--json"], "stdin": "" },
  "assert": [ { "exit": 0 }, { "stdout": { "json_path": "$.name", "equals": "seo-workflow-orchestrator" } },
              { "file": "seo.config.yaml", "exists": true } ] }
```

Limits (`CLI_LIMITS`): `run.args` up to 64 strings of 4096 characters, no NUL; `stdin` up to 64 KiB; up to 50 setup files of up to 256 KiB each; up to 10 setup runs; up to 100 assertions. At least one `{ "exit": 0..255 }` assertion is required (like `status` for `api`). Other assertions: `{ "stdout" | "stderr": <text check> }`, `{ "file": <path>, "exists": true | false }`, `{ "file": <path>, <text check> }`. A text check is `equals`, `contains`, `not_contains` or `matches` on the whole text, or `json_path` with `equals`, `contains`, `not_contains`, `count` or `matches` (the text must parse as JSON). `json_path` and regex rules are the `api` ones; an empty `contains` or `matches` is refused. File paths are relative, forward slashes, no `..`, no leading `/`, at most 256 characters; after the run each is resolved with `realpath` and must stay inside the case folder (a symlink pointing out fails the assertion and is never read). Streams and files over 1 MiB fail or block the scenario.

### How a run differs from an API run

- **Fresh per-run temp.** Every run of every scenario gets its own run temp with an empty **case folder** (the command's working directory), a `HOME` and a `TMPDIR` inside it. Nothing carries between runs or scenarios, and an earlier run's folders are not reachable.
- **Read-only worktree.** The worktree is mounted read-only for the run phase (unlike `api`, where it stays writable); the case folder and run temp are the only writable places. A command that writes into its own source tree fails, which is the honest result.
- **Hard-link refusal.** A file in the case folder that is a hard link (link count above 1) is not read, so a command cannot point an assertion at a file outside the folder.
- **No network except unix sockets inside the run's own temp, no port.** Network is `none` (TCP and UDP denied; a unix socket is allowed only when its path is inside the run temp, so a runner such as tsx can open its IPC socket); there is no app start, seed, stop or port check. Environment is `allowEnv` from `app.env_example` plus `CI=1` and `NO_COLOR=1`. The survivor scan runs after every invocation, setup runs included.
- **Setup.** `setup.files` are written first, then `setup.runs` in order; a non-zero exit of a setup run makes the scenario `blocked`. A timeout, a spawn failure or an over-size stream is `blocked` too.
- Both runs must pass; disagreement is `fail` with `flaky: true`. The verdict file is unchanged (7 keys); the kind is part of `scenarios_hash`.

### Unverifiable sets and refusals

`factory scenarios` reports a stored set the verifier cannot run as `unverifiable (<why>)` (counted in its summary line; the set stays stored). The reasons:

| Reason | Meaning | Fix |
|---|---|---|
| `mixed kinds` | `cli` together with `api` or `ui` in one set | all `api`, all `cli`, all `ui`, or `api` plus `ui` |
| `mixed contracts` | the spec has both an HTTP and a CLI contract | give the spec one contract |
| `needs app.cli` | a `cli` set and no usable `app.cli` on the base | set `app.cli` |
| `needs app.start` | an `api` or `ui` set and no startable app on the base | set `app.start`, `base_url`, `ready` |
| `needs app.ui` | a set with `ui` scenarios and no `app.ui` on the base | set `app.ui` (`{"entry": "/"}`) |
| `needs browser` | a set with `ui` scenarios and no current browser check | run `factory browser --check` |
| `no scenarios` | no runnable scenarios | re-run `factory scenarios` |

`factory run` refuses at start (exit 1, with a `fix:` line) when a picked feature is unverifiable, instead of building it and holding it at verification. The check applies to a **new run**; resuming (`--continue`) does not repeat it. Use `--only` to run the other features.

### Fix brief

A failing `cli` scenario uses the same symptom brief plus one fixed word, the failed family (`exit`, `stdout`, `stderr`, `file`, `run`, `setup`). Program output, arguments and expected values are never included. `verifyFeature` returns the words as `families`; they are kept **in the driver's memory only** (not in the verdict), for that sha, and are **lost when the driver restarts**, after which the brief has the generic line.

### Worked example

Spec excerpt: `## CLI contract` with `` - `seo about --json` `` and AC-1 "prints the package name". Config: `"app": { "cli": { "command": ["node", "./node_modules/tsx/dist/cli.mjs", "./src/cli.ts"] } }`. The author stores S-1 as the JSON above (without setup), `factory scenarios` approves it, `factory run` builds the feature, and at `ci_passed` the verifier runs `node .../cli.mjs .../src/cli.ts about --json` twice in two fresh case folders, checks exit 0 and the `$.name` value, and posts `factory/verified` on a pass.

## UI scenarios (Phase 1b)

A `ui` scenario describes, in prose, what a person does in a web page and what must be true afterwards. A deterministic checker cannot judge prose, so an LLM evaluator drives a real browser against the app built from the PR head, and the driver accepts its report only when the driver's own records back it up. The scenario runs inside the same verifier as `api` scenarios: the same worktree, sandbox, app start, survivor and escape checks, verdict file (still 7 keys), `factory/verified` and merge gate. Spec: `docs/factory/specs/phase-1b-ui-evaluator.md` (revision 3; the decision numbers `U1` to `U58` below point into it).

### What is built and what is not

The code is tested against a **fake `claude`** (which acts as a real MCP client of the real tap) and a **fake browser server** (valid PNGs, Playwright-like snapshots). Slice 0 (2026-11-29, [spike doc](../../../docs/factory/spikes/browser-sandbox.md)) also ran the real browser check and 50 real evaluator sessions against a one-page task UI through a pass-through tap, with the driver's own checks applied afterwards. The full driver path (`factory run` with a real evaluator) has not run yet.

| Piece | Status |
|---|---|
| `ui` shape, limits, lint, UI contract, `app.ui`, config keys (`verification.*.evaluator`, `budgets.feature.verify_tokens`) | built, tested |
| The tap (method and tool allowlists, caps, call log), reply, tool-surface, content and evidence checks, run token | built, tested against fakes |
| `runUiScenario`, `verifyFeature` dispatch, retry, steered runs, teardown, time budget, `factory evidence` | built, tested against fakes |
| Driver: `evaluator_fault` hold, block at the second hold, budget hold from `ci_passed`, verification cap, preflight, run record fields | built, tested against fakes |
| `browser` sandbox role | **measured** (Slice 0): no extra exact mach names, one prefix (`org.chromium.Chromium.MachPortRendezvousServer.`, residual: another Chromium-bundle process's rendezvous service), shm and semaphores denied; seatbelt-only probes all blocked |
| The browser tools (`@playwright/mcp`, `playwright-core`, Chromium) | **pinned**: `core/browser/package-lock.json` (`@playwright/mcp` 0.0.85, `playwright-core` 1.66.0-alpha-2026-11-09, chrome-headless-shell revision 1254). You install them (below); `browserStatus` stays `needs browser` until `factory browser --check` passes on your machine (it passed on the Slice 0 machine) |
| The evaluator argv, the init event shape, the `browser` tool-name spelling, the stdin prompt, the side-file deny list in `builder.json`, a per-role `CLAUDE_CONFIG_DIR` | **measured** (Slice 0, claude 2.1.332): the argv works as written (no `--allowedTools` needed), the init event lists exactly the 15 browser tools (with the host's `browser` server prefix) and the `browser` server, `tool_use` names are the host's `browser`-prefixed tool names, the prompt is read from stdin, and no new side file held page or scenario text. A separate `CLAUDE_CONFIG_DIR` is **not usable** with subscription auth ("Not logged in"), so the evaluator uses the default config dir. The init event lists no extra built-in names, so the deny list was not changed |
| A fresh, empty browser context after `browser_close` and a navigate under `--isolated` (A13), which the setup close and the persistence check rely on to catch `localStorage` stubs | **measured**: cookies and `localStorage` are gone after the close (the close ends the whole Chromium process tree) |
| Slice 0 measurements (tokens per session, mini-probe) | **done on one small page**: 48 sessions, mean 7,888 tokens (`tokensOf`), max 10,421, mean 59,600 `cache_read`, about 14 turns. The good case passed every run. Four of five bad cases were caught; a page that deletes only in the browser (no request) passed. The preflight estimate is 25,000 tokens per session. Real pages have bigger snapshots: the benchmark recalibrates it |
| The benchmark (fixture UI, 47 frontend-only cases, held-out manifest, runner `--kind ui`) | **built, structure-tested** (`bench/factory/README.md`); **not yet run for real**: the staged acceptance run (Stages A to D) needs the person's go-ahead for its token budget |

Nothing on this page is "measured" except where it says so.

### Config and contract

- **`app.ui`** in `.product/delivery.json` on the base branch: `{ "entry": "/" }` (default `null`). `entry` is a page path (starts with `/`, up to 256 characters, no `//`, `..`, query, fragment or placeholder). A `ui` set needs `app.ui` as well as `app.start`, `app.base_url` and `app.ready`. The browser is only ever sent to the app at `app.base_url` (with `localhost` pinned to `127.0.0.1`, as `api` requests are, so the app must listen on 127.0.0.1).
- **`## UI contract`** (optional spec section): one backticked page path per bullet, like the HTTP contract; `<name>` stands for exactly one non-empty segment. It is part of the criteria hash. A scenario's `start` may name only a **placeholder-free** entry, exactly (no query, no fragment); a parameterised page such as `/projects/<id>` is listed for the record and reached by steps only, because the author cannot know ids. With no UI contract, `start` is absent or `/` and the evaluator begins at `app.ui.entry`.
- **Kind rules (U4, U5).** A `ui` scenario needs a UI contract, or a spec with neither an HTTP nor a CLI contract. Allowed sets: all `api`, all `cli`, all `ui`, or `api` plus `ui`. `cli` with anything else is `mixed kinds`; a CLI contract together with an HTTP or UI contract is `mixed contracts`.
- **Per-scenario turn cap.** Each evaluator session gets `min(verification.max_turns.evaluator, 20 + 4 x (setup + steps) + 2 x expect)` turns for its own scenario, never below 5 (one step and one expectation give 26; the Slice 0 probe's larger scenarios give 34 to 38 against 14 turns on average and 19 at most). The prompt the model sees is unchanged. `verification.max_turns.evaluator` is **only the ceiling**: raising it cannot raise a small scenario's cap, only editing the (hash-approved) scenario to add entries does. A session that hits its cap is a `max_turns` evaluator fault, never a pass: the scenario is retried once with the same cap (2 sessions), and the second fault holds the feature (`hold_kind: evaluator`); a person retry costs 2 more sessions, and the second evaluator hold blocks the feature. So a cap that is too small costs 4 sessions and a block, which is why the base is generous. The api scenarios start no model session, so they have no cap. **Task 10 recalibrates** the base if any evaluator session uses about 70% or more of its cap (turns against `uiTurnCap`) or any `max_turns` fault appears.
- **Own criteria always run.** Every scenario of the feature's own criteria runs, whichever files the diff touches. Skipping regression-set scenarios whose files the diff does not touch is **deferred** (not built); nothing here skips a scenario.
- **Config keys:** `verification.session_timeout_s.evaluator` (60 to 7200, default 900), `verification.max_turns.evaluator` (5 to 1000, default 60), `verification.model.evaluator` (default `null`: the account default), `budgets.feature.verify_tokens` (default 2,000,000). Tables: [config.md](config.md).

### Scenario shape and limits

```json
{ "id": "S-3", "covers": ["AC-2"], "kind": "ui", "start": "/", "viewport": "desktop",
  "setup": ["Add a project named fx-1a2b3c"],
  "steps": ["Open the project list", "Delete the project named fx-1a2b3c"],
  "expect": ["The project list shows 1 fewer project", { "absent": "fx-1a2b3c" }] }
```

Limits (`UI_LIMITS`): `setup` 0 to 20 entries, `steps` 1 to 20, `expect` 1 to 10; every entry a non-empty string of at most 500 characters (an `expect` entry may be `{ "absent": "<text>" }`, an absence expectation); at most 8 KiB of UTF-8 across the three; at most 10 `ui` scenarios per feature; unknown keys refused. `viewport` is `desktop` (1280 by 800, the default) or `mobile` (390 by 844). No URL scheme (`scheme://`, `javascript:`, `data:`, `file:`, any case) in any string. A scenario with `setup` must carry the canary in its setup **and** in at least one `expect` entry (lint). Authoring rules the lint cannot check, stated in the author prompt: each step is one user action ("look at X" belongs in `expect`); expectations describe the state after the last step (an intermediate state gets its own scenario); any expectation about persisted data goes in a scenario with `setup`; prefer `api` where an endpoint can show the same thing.

### The evaluator session

One fresh `claude -p` session per scenario run ([factory-driver.md](factory-driver.md#roles-and-sessions) has the argv and settings, marked provisional). Its prompt (`core/prompts/evaluator.md`) goes in on **stdin**, never argv, with one scenario as data; the app's content is declared untrusted, the evaluator may change state only through the scenario's setup and steps, must stay on the origin, fail when unsure and quote what it saw. The prompt is not a barrier; these are:

- **Tool surface, enforced at init.** The stream's init event must list exactly one connected server, `browser`, and only allowed tools including navigate, snapshot, screenshot and close. If not, the session's process group is killed at once, before any tool runs (`tool_surface` fault); a `tool_use` outside the set is `foreign_tool`.
- **The tap (`mcptap.mjs`).** The `browser` server the session sees is a driver-owned proxy in front of the real Playwright MCP server. In both directions it passes only `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`, `notifications/cancelled` (from the client) and responses plus `notifications/progress` (from the server); everything else (sampling, elicitation, roots, resources, prompts, logging, completion) is refused and logged, and `initialize` is stripped of `instructions` and every capability but `tools`. Tool allowlist: `browser_navigate`, `browser_navigate_back`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_fill_form`, `browser_select_option`, `browser_press_key`, `browser_hover`, `browser_wait_for`, `browser_handle_dialog`, `browser_take_screenshot`, `browser_console_messages`, `browser_network_requests`, `browser_close`. Anything else (`browser_evaluate`, `browser_run_code`, ...) is refused because it is absent, not because it is on a deny list. `browser_navigate` takes the pinned origin only; screenshots are rewritten to PNG with a filename `expect-<n>.png` or `step-<n>.png`. Caps: 1 MiB per client message, 8 MiB per server result (larger refused), 256 KiB of result sent to the model (a fixed truncation marker), 1 MiB captured per snapshot, 10,000 logged calls. The log line is written before the response is forwarded and never holds typed text.
- **The browser** runs under the `browser` seatbelt profile with `--no-sandbox` (a nested seatbelt cannot be applied): reads of the pinned tools dir and system files, writes only to its own browser run temp, outbound `localhost:<app port>` only, unix sockets inside that temp. The app's own profile is unchanged, byte for byte (a golden test pins it), and the app can neither read nor write the browser run temp (that last claim needs the real-sandbox test of gate G-A; the fake suite does not prove it).

### How a run is checked (a pass needs all of it)

Each run gets its own seed, app start, browser run temp, evidence dir and session. Before the session the driver draws a fresh **run token** (`fx-<6 hex>`, never the stored canary) and substitutes it for every canary in the prompt's setup, steps and expect, so data left by another run, scenario or verification cannot satisfy a check. After the session, in this order of judgement:

1. Interruptions (usage limit, stop) raise `VerifyInterrupted`; **a steered run** (a refused tool call or server request: an off-origin navigate, a tool off the allowlist, a bad screenshot name) is `fail` before anything else is looked at.
2. Other session failures, a bad init surface, a truncated stream, a stream whose `browser` tool names do not equal the tap's, an unreadable tap log or no navigation to the start URL are evaluator faults.
3. The reply must be one JSON object (at most 64 KiB). A code fence is tolerated, and so is one short preface sentence (at most 500 characters, no braces, brackets or backticks) followed by a blank line, which the model wrote in about 1 real session in 10 despite the prompt: `status` `pass`/`fail`/`blocked`, a `family`, and one `expect` entry per expectation (`n`, `status`, `evidence: ["expect-<n>.png"]`, and for a presence expectation a `ref` and a 4 to 120 character `quote`). A `fail` entry may leave `evidence` out (read as `[]`). `pass` needs `family: null` and every entry `pass`; `blocked` needs family `setup` or `navigate` and no entries.
4. **State calls:** at least `setup.length` successful state-changing calls before the setup close and at least `steps.length` after it (navigates to the start URL do not count). **Order:** the last successful snapshot comes after the last state call, and a successful screenshot of each `expect-<n>.png` comes after it.
5. **Setup close (U46).** With `setup`, the evaluator must `browser_close` after the last setup action, navigate to the start URL again and take a snapshot (the persistence snapshot) before the first step. That the new context then has no cookies, storage or cache is **assumed, not measured** (spec assumption A13: under `--isolated`, `browser_close` followed by a navigate opens a fresh context; gate G-A). If A13 is wrong, a stub that keeps the setup data in `localStorage` would show it again after the close; the spec's fallback is the tap restarting the browser server when it sees the `browser_close`.
6. **Content rule (U40).** The persistence snapshot must contain the run token (so the server stored the setup data; a stub that keeps it in `localStorage` fails, if A13 holds). In the final snapshot, a presence expectation whose text contains the canary must show the run token; an absence expectation whose text contains it must **not** show the run token; each presence `quote` must appear verbatim (whitespace normalised) on a snapshot line that carries that expectation's `[ref=<ref>]`. For the persistence and presence checks the token counts only as **page text**: the name or value of a snapshot line, never the `Page URL` or `Page Title` lines, console sections, or an editable control (`textbox`, `searchbox`, `combobox`, `spinbutton`) whose text the evaluator could have typed itself. The absence check still looks at the whole capture (the conservative direction). A snapshot over the 1 MiB capture cap is a fault.
7. **Files.** Each `expect-<n>.png` is a regular, single-link file directly in the evidence dir (created empty just before the session), opened with `O_NOFOLLOW`, at most 10 MiB, a PNG with a valid header (1 to 8192 px per side), created inside the session window by the real clock. Other files there are ignored and never read.

The screenshots are an **audit trail for people**; the driver does not inspect their content. After a run the evidence dir, tap dir, reply and `run.json` move to `FACTORY_HOME/evidence/<key>/<ID>/<sha>/<S-n>/r<k>/`; only the latest sha per feature is kept. `factory evidence ID` lists them (names and paths, never contents). **Spot-check the PNGs of the first 5 to 10 passing `ui` features** before relying on auto-merge: use `verification.scenario_approval: "human"` and `merge.mode: "pr-only"` for them.

### Flow in `verifyFeature`

`api` scenarios run first. If any is not a clean pass, the `ui` scenarios are recorded `blocked` without a session and are left out of that verification's brief. Each `ui` scenario then runs up to twice (`RUNS = 2`): run 2 is skipped when run 1 did not pass (a `fail` or `blocked` needs no second look), and a pass needs both runs to pass; disagreement is `fail` with `flaky: true`. The second session controls judgement variance; it is **not** an injection control, because both sessions see the same page. After every run the app is stopped and the survivor checks run, with the browser run temps added to the markers. Browser teardown: SIGTERM then SIGKILL to the browser server's process group (recorded in the lock as soon as the tap writes its group id), then SIGKILL of every process the survivor scan attributes to the browser run temp (Chromium detaches into its own group), then the normal escape check. A process that survives all of that is an escape (the run throws, the temp is kept). If the driver itself is interrupted mid-session (Ctrl-C, SIGTERM, SIGHUP), an exit cleanup SIGKILLs the browser server's group, and the lock file is kept with its recorded group and browser run temp (the lock is held until a teardown confirms), so the next start takes it over and sweeps what is left.

### Outcomes, families and the brief

| Outcome | Result |
|---|---|
| A valid `fail` reply | `fail`, with a family word; run 2 skipped |
| A valid `blocked` reply, or the app never ready or died | `blocked` (the verdict fails) |
| **Steered** run (refused tool, method, origin or filename) | `fail` with no family word; counted in `steered_runs`. An honest app does not steer; this rarely costs a good feature and keeps a hostile page from turning a failure into a hold |
| **Evaluator fault** (`session_failed`, `timeout`, `max_turns`, `no_result`, `malformed_reply`, `no_navigation`, `tool_surface`, `foreign_tool`, `stream_mismatch`, `stream_truncated`, `evidence_missing`, `evidence_untracked`, `evidence_bad_file`, `content_unmatched`) | retried once from a fresh seed, app, browser and session. A second fault in a row ends the verification with `EvaluatorFault` and **no verdict**; the driver parks the feature (`hold_kind: evaluator`, no fix round). At the **second** evaluator hold on the same feature (across shas) it blocks the feature instead ("the UI evaluator could not verify this feature twice"), so a builder cannot cycle a feature through holds |
| Usage limit, stop, budget | `VerifyInterrupted`: no verdict, the feature stays at `ci_passed` (or is budget-held there); [run-control.md](run-control.md) |

An evaluator **timeout is a fault, not a Phase 2 interruption** (a timed-out session leaves no reusable work; this departs from the parent spec). `UI_FAMILIES` are `setup`, `navigate`, `action`, `content`, `error`; the brief line is `<IDs>: a page did not show or do what was expected (<family>)`, with no family for a steered run, a run blocked on the app side (never ready, died) or a scenario skipped after an `api` failure (a `blocked` reply carries its own `setup` or `navigate` family). The builder never sees page text, expectation text, quotes or evaluator output. After a driver restart the brief is recomputed from the stored verdict, which has no families, so it uses the no-family line. The run token and canary are forbidden strings in the brief and never reach a verdict, outcome or terminal line.

### Costs and budget

- **Cost levers, in order:** prefer `api` where an endpoint can show it; `api` runs first and `ui` is skipped on an `api` failure; at most 10 `ui` scenarios; run 2 skipped after a failed run 1; no screenshots in the model's context; 256 KiB cut on tool results; a per-scenario turn cap (below, at most the configured 60 turns per session).
- **Time budget.** For a set with `ui` scenarios: `min(86400, 7200 + nUi x 4 x (session_timeout_s.evaluator + 180))` seconds (the 4 covers run 1, its retry, run 2 and its retry). Each session's timeout is clipped to the seconds left and needs at least 60 s to start; otherwise the verification throws on its budget.
- **Token cap.** Evaluator tokens count against `budgets.feature.verify_tokens` (default 2,000,000) and the day cap, never against the builder's feature token or turn caps. Before the first evaluator session the driver parks the feature as a budget hold at `ci_passed` when `nUi x 2 x 25,000` exceeds what is left of the cap. 25,000 is about three times the Slice 0 mean (7,888 tokens per session on a one-page UI, max 10,421). It is an estimate, not a bound: a session is bounded only by its turns and the model's context, so a hold mid-way stays possible.
- A `ui` verification is a lot of sessions: a feature with 4 passing scenarios is 8 sessions, each fault or retry adds more.

### Browser tools: install and check

The tools live under `FACTORY_HOME/tools/browser/<version>/`, installed from a lockfile in this repository, never from the product repo. Commands (`factory browser --check` prints the exact ones with your paths when the tools are missing):

```
mkdir -p <tools dir> && cp <skill-dir>/core/browser/{package.json,package-lock.json} <tools dir>/
npm ci --ignore-scripts --prefix <tools dir>
PLAYWRIGHT_BROWSERS_PATH=<tools dir>/ms-playwright <tools dir>/node_modules/.bin/playwright install chromium-headless-shell
node <skill-dir>/core/scripts/factory.mjs browser --check
```

The pinned versions are in `core/browser/package.json` and `package-lock.json`. Until you install them and the check passes, `factory browser --check` reports `not ready` with the install command as its fix, and every `ui` set reads `needs browser`. Because of a Playwright socket path limit, the browser run temp (`realpath(FACTORY_HOME)/tmp/<24 hex>`) must be at most 63 bytes, so `FACTORY_HOME` may be at most 34 bytes long (`~/.factory` is fine); a longer one is refused before the server starts. The check uses no model: it verifies the tools tree against its manifest (sorted `(path, size, sha256)`, symlinks recorded by target and only allowed inside the tree), serves a fixture page, drives the tap and the sandboxed server itself (navigate, close, navigate, snapshot, screenshot), applies the PNG file rules, then runs a second **probe pass** that widens the tap origin rule and `--allowed-origins` so only the seatbelt can refuse, and the fixture page's script tries to reach a second local port, a public host and a `file://` sentinel (all must fail, and the check's listener must see no connection). It also checks at the tap layer that `browser_evaluate` and a `sampling/createMessage` request are refused. On success it saves `FACTORY_HOME/probes/browser.json` (version and the sha of the manifest, rendered profile, tap and evaluator settings). The status is current only while every sha still matches the code and tools; changing any of them needs a new check. The check passed against the real pinned tools on the Slice 0 machine (macOS 26.6, about 5 s). The server argv adds `--executable-path <headless shell>` (`--browser chromium` alone looks for Chrome for Testing) and `--no-webmcp`, and the tap starts the server in the evidence dir.

### Worked example

Spec excerpt: `## UI contract` with `` - `/` `` and AC-1 "a project added in the form appears in the list". Config: `"app": { "start": [...], "base_url": "http://localhost:3000", "ready": {...}, "ui": { "entry": "/" } }`. The author stores S-1 with `setup: ["Add a project named fx-1a2b3c"]` and `expect: ["The project list shows fx-1a2b3c"]`; `factory scenarios` approves it; `factory run` builds the feature. At `ci_passed` the driver checks `needs browser` is clear, starts the app, and for run 1 starts an evaluator session whose prompt carries a fresh token in place of `fx-1a2b3c`. The evaluator adds the project, closes the browser, reopens the start URL (the persistence snapshot must show the token), reads the final snapshot, takes `expect-1.png` and answers with a `ref` and `quote`. The driver checks the stream against the tap log, the PNG, the token and the quote, stops the app, tears the browser down, and repeats for run 2. Both pass: the verdict passes and `factory/verified` is posted. A stub that kept the project only in `localStorage` fails the persistence snapshot (`content_unmatched`, a fault, retried once and then held) rather than passing, provided the closed browser really comes back with empty storage (A13, unmeasured).

### What the checks do not catch

These pass every deterministic check, so only the model's judgement (and the second session, for variance) can catch them, and nothing has measured how often it does: a page that dumps the API's raw JSON with the right words; text that is in the accessibility tree but not visible (sr-only, `opacity:0`, off-screen); values typed in the steps and echoed client-side without being stored (the persistence check covers `setup` values only); a scenario with no `setup` (no token, and the builder can read the spec, so a fixed page that matches the spec's text passes); right words with the wrong meaning; and **absence on the wrong page** (the check only proves the run token is gone from the final snapshot, not that it is the page the token was on). The same injection reaches both sessions. A cost, not a gap: a steered run caused by the evaluator's own slip (a bad screenshot name, or reaching for a refused tool such as `browser_evaluate` unprompted) on an honest app is still a `fail` with no family, so it spends a builder fix round.

### Unverifiable table and refusals

The `needs app.ui` and `needs browser` reasons are in the [unverifiable table](#unverifiable-sets-and-refusals). `factory scenarios` and `factory run` print the fix (`set app.ui` / `run factory browser --check`).

### Deferred to 1b.2

**Checkpoint (U31).** After each finished `ui` run the verifier writes `FACTORY_HOME/checkpoints/<owner>__<repo>/<FEATURE-ID>.<sha>.json` (the run's status, family and steered flag, never page text). An interruption (a usage limit, a stop, a budget hold) or a driver crash keeps it, and the next verification of the same commit reuses the finished runs, so `factory run --continue` or a raised budget does not repeat them. It is reused only when the sha, `scenarios_hash`, `criteria_hash` and `evaluator_hash` (the evaluator prompt and the effective model, fallback model included) all match; a symlink, a file over 1 MiB, bad JSON or a wrong shape is ignored and every run starts again. Writing the verdict deletes it. A failed checkpoint write costs a repeat, never a wrong result. The feature's evidence dir is still cleared at the start of a verification: a reused run's evidence was already checked when the run finished.

Not measured: the UI benchmark's real run (Stages A to D) has not happened, so no catch rate, false-reject rate or cost share exists yet. The tools tree is re-hashed against the saved probe once at every `factory run` start (a changed tree refuses a `ui` feature with `needs browser`); `factory scenarios` and the verifier's own check keep the cheaper status, which compares the probe to the code and version only.

## Verification run (`verifyFeature`)

Started by the driver at `ci_passed`, for the commit CI passed (`ci_sha`), after it checked that no builder process survives. Needs `app.start`, a local `app.base_url` with a port, and `app.ready` (a `ui` set also needs `app.ui`) (`url` on the same port, or `log_pattern`) in the base config.

1. A stored verdict for this sha with matching hashes and `pass` is reused (no run).
2. Refuses (throws) when: the sandbox is unavailable; the app port is in use on 127.0.0.1 or `::1`; the base ref or sha is missing in the driver clone; a set with `ui` scenarios has no `app.ui`, no current browser check (`needs browser`), more than 10 `ui` scenarios, a malformed `ui` scenario, or the lock seams the browser temps are recorded in are missing; there are no API scenarios or more than 1000; `criteria_hash` is not current; a leftover worktree still has a live process.
3. `git worktree add` at `FACTORY_HOME/work/<repo-key>/<ID>-<sha>/`, from the driver clone.
4. Setup phase: `app.setup` in the sandbox (worktree and run temp writable; network TCP 80/443 to any host except localhost, plus name resolution, so LAN and cloud-metadata addresses stay reachable: known gap). A failed setup makes every scenario `blocked`.
5. Run phase, per scenario, twice: `app.seed`, `app.start`, wait for ready, run the scenario, then `app.stop` and a process-group kill. Network: the app port on localhost only. A failed seed, an app that never gets ready or dies mid-scenario makes that run `blocked`. Both runs must pass; disagreement is `fail` with `flaky: true`.
6. After every sandboxed phase, whatever its exit: nothing may listen on the app port (127.0.0.1 or `::1`) and no process may carry the worktree or run-temp path in its argv, environment (`ps -E`) or cwd (`lsof`). Otherwise the run is **escaped**: it throws, and the worktree and run temp are left in place with no git call on them.
7. Overall budget 7200 s, checked before every phase (for a set with `ui` scenarios the budget is larger, see [Costs](#costs-and-budget)). Setup 900 s, seed 600 s, stop 30 s.
8. The verdict is written after the in-run survivor check that follows the last scenario. A final sweep then runs (port and survivors again); if it finds an escape, the just-written verdict is deleted (or, if that fails, overwritten as `fail` so it is never reused or posted) and the run throws. Otherwise the worktree is renamed into `FACTORY_HOME/trash/` and pruned, then deleted.

A throw means the driver holds the feature (`hold_kind: verification`); no fix round is used.

### Fix-loop outcomes

| Outcome | Driver action |
|---|---|
| A failed verdict (or CI failure) with fix rounds left | a fix round (`symptom_fix` or `ci_fix`), counted in `fix_rounds` |
| Rounds used up (`fix_rounds` = `limits.max_fix_rounds`) | `blocked`, as before |
| **Convergence**: the same failure signature as the previous failure, with a fix round between them (Phase 4) | held, `hold_kind: no_progress`, no further round. The signature is driver-owned data only: the sorted cleaned CI check names, or the sorted `<scenario id>:<family word or status>` of the non-passing results (`ci:` and `verify:` signatures never match each other). The reason and the attention row name those ids and words, and only allow-listed check names (the rest counted), never scenario text, agent output or logs. It counts toward the circuit breaker like a blocked feature. A retry with no fix round in between never converges. Budget shape (exit criterion 5): with `max_fix_rounds: 3` the feature is held after the build and one fix session, so a loop that repeats itself stops at two builder sessions (for 300k-token sessions, 600k of a 3M `budgets.feature.tokens`, below 60%) rather than spending up to the round cap. `deliver retry` releases it and empties `fail_sigs`; the rounds left are kept |

The family words of the last failures are stored with their signatures in the queue (`fail_sigs`, under `FACTORY_HOME`); they still never reach the verdict file or the builder.

## Services, migrations and several processes (Phase 1c)

Spec: `docs/factory/specs/phase-1c-infra-sandbox.md` (its "Deviations (implementation)" section lists where the code differs).
Exit record: `docs/factory/spikes/infra-exit-2026-12-08.md`.

### Config

All of it is read from `.product/delivery.json` on `origin/<base>`, like every app command ([config.md](config.md)):
- `app.services`: `postgres` and/or `redis`, each `{ image: "<name>@sha256:<64 hex>", version }` (`extensions` for postgres, from a
  fixed allowlist). The digest is the pin. `version` is digits and dots only, such as `"17"` or `"7.2"`; a suffix such as
  `-bookworm` is a config error. After start, the driver checks the server's version against it: postgres
  `SHOW server_version`, redis `INFO server`. Every dotted component must match, so `"17"` matches 17.2. A mismatch is a
  driver-side fault (hold `infra`).
- `app.migrate`: `{ argv, env }`. `app.seed`: a list or `{ argv, env }`.
- `app.processes`: 1-10 of `{ name, start, ready, env?, depends_on?, entry?, connects? }`, with exactly one `entry`.
- `app.start` cannot be combined with `app.processes`, `app.services` or `app.migrate`: each combination is a config error.

Placeholders, resolved per run by the driver:
- `{port}`: the process's own port, only inside that process.
- `{process.NAME.url}`: another process's URL.
- `{postgres.owner_url}`: the database owner. Only `app.migrate` and `app.seed` get it; a runtime process never does.
- `{postgres.app_url}` and `{redis.url}`: the non-owner app role and the Redis builder user.

`{{` and `}}` are literal braces. Any other `{...}` is a config error. Every URL uses `127.0.0.1`.

### Lifecycle (`verifyFeature`, multi-process path)

1. Preflight: Docker reachable (otherwise hold `docker`). The lock seams must exist (`recordRunId`, `recordGroup`, `forgetGroup`);
   without them verification refuses before anything starts.
2. Worktree and run temp. The run temp is recorded in the lock as a marker before use (see "Crash cleanup" below).
3. The run id `v-<hex>` is recorded in the lock, and an exit-time removal of its containers is registered. Then the services are
   provisioned:
   - one container each: `--pull never`, read-only, cap-drop ALL, tmpfs data, published on `127.0.0.1` only
   - labels `factory.run=<run id>` and `factory.home=<hash of FACTORY_HOME>`
   - then the version check, and bootstrap: roles `app_owner` and `app_user` (no superuser rights), the database, the allowed
     extensions, and the Redis ACL user `app`

   Provisioning happens before `app.setup`; setup's `registries` network denies every localhost port.
4. `app.setup` in the sandbox, as before.
5. `app.migrate`, as the owner, with network access to the Postgres port only.
   - A failure or timeout makes every scenario `blocked` (family `setup`).
   - If it succeeds, it runs a second time on the migrated database (same command, sandbox and env). A failure there is a `fail`
     verdict: no scenario runs, the verdict carries `migrate_rerun: "fail"`, and the builder sees one fixed line, `app.migrate
     fails when it runs again on an already migrated database`. Deploys run migrations again on every release, so a migration
     must be safe to repeat.

   This second run is one extra migrate per verification, outside the per-scenario-run overhead gate. Readiness C12 checks the
   same on the base only.
6. The template snapshot is taken once: superuser-owned, `datallowconn=false`, CONNECT revoked.
7. Each scenario run (two per scenario):
   1. Clone the database from the template and assert `pg_db_role_setting` is empty. Restart Redis: data, scripts and functions
      are gone, and the ACL is re-applied.
   2. Run `app.seed`.
   3. Start each process in `depends_on` order, each in its own sandbox, and record its process group in the lock. Wait until it
      is ready.
   4. Run the scenario against the **entry** process: API scenarios and `ui` start URLs use the entry process's origin.
   5. Stop the processes in reverse order and forget their groups. Run the after-phase check: no listener on any run port, on
      either loopback, and no survivor.
8. Teardown: the containers are removed (`rm -f -v`), then the run id's label is checked again. A container left behind is an
   escape: no verdict is kept. Then the final checks and the verdict.

### Sandbox per process

| What | Binds | Connects to (localhost ports) |
|---|---|---|
| `app.setup` | nothing | none on localhost (`registries`: TCP 80/443 elsewhere) |
| `app.migrate` | nothing | Postgres only |
| `app.seed` | nothing | the configured services |
| a process | its own `{port}` only | the processes and services in its `connects`; without `connects`, every other process and no service |

The Docker daemon sockets, and ports 2375 and 2376, are always denied. Each sandboxed phase gets `TMPDIR` inside the run temp.

### Faults and holds (what the operator sees)

| Hold kind | When | What to do |
|---|---|---|
| `docker` | `app.services` is set and Docker cannot be reached | start Docker, then `deliver retry <ID>` |
| `infra` | a driver-side service fault (a missing image, a container that never gets ready, a version mismatch, a failed admin query) on both attempts of one verification, before any builder phase touched the services | read the reason in the driver's run log (`<ID> infra fault: ...`, redacted), fix it (often `deliver prepare`), then `deliver retry <ID>` |
| `infra_limit` | the feature already had 2 `infra` holds; the next verification does not run | fix the cause, then `deliver retry <ID>`: this resets the count |

A service fault after a builder phase used the services (a clone or a restart that fails while the daemon still answers) is the
builder's outcome: a `blocked` run, not a hold. Its reason is also logged driver-side (`<ID> service fault: ...`). No fault text
ever reaches the builder's brief.

### `deliver prepare`

`docker run` never pulls. `deliver prepare` pulls the images named in the base config, by digest, and checks the digest of what it
got. Run it once per image change. A missing image is an `infra` fault that names this command.

### Crash cleanup and the startup Docker sweep

- **The lock records:**
  - each verification's run id, before any container starts
  - each app process group, right after its spawn
  - each run temp, as a marker
- **At the next `factory run` start:**
  - recorded groups are killed if their leader is still the same process
  - every process whose `TMPDIR` or `HOME` is inside a recorded run temp is killed (markers under `<FACTORY_HOME>/tmp` only;
    another marker is a leftover and stops the run)
  - leftover work dirs are removed, or counted as leftovers when a process still uses them
- **On exit or a signal,** a verification removes its own containers by run id.
- **The startup Docker sweep** (`factory run`, after the lock, before any work) removes `factory.run` containers and dangling
  volumes that meet all of these:
  - their `factory.home` is this FACTORY_HOME's hash
  - no live lock under this FACTORY_HOME records their run id (re-checked right before each removal)
- **What the sweep never removes:**
  - another FACTORY_HOME's objects
  - unlabeled containers
  - an object labeled `factory.run` without `factory.home` (an older version left it). The run refuses until a person removes it,
    and the message gives the docker commands.

  Limit: only the locks under this FACTORY_HOME are visible, so two drivers that share a FACTORY_HOME must not run their sweeps
  across each other's repositories without their locks. That is the normal case, because the locks are per repository under the
  same home.
- **Probes, gated tests and soak.** Each removes only its own containers, by its own run ids. The crash soak (`infra-soak.mjs`)
  and the fixture test use a private FACTORY_HOME. The threat probes (`infra-probes.test.mjs`) and the bench's migrate test
  label their containers with the default FACTORY_HOME's hash (normally `~/.factory`). A `factory run` that starts meanwhile can
  therefore sweep them, because no lock records their run ids. The soak refuses to start while any `factory.run` container exists.
  Do not run any of them during a factory run, or two of them at once.

### Readiness

C11 to C14 apply when `app.services` is configured ([readiness.md](readiness.md)). A config with `app.processes` but no
`app.services` cannot reach level 4 today: C6 needs `app.start`, and the C6-C8 waiver applies only with services and processes
together. That fails closed (merge refused under `readiness.min_level: 4`); it is a known gap, recorded in the spec deviations.

## Verdict file

`FACTORY_HOME/verdicts/<owner>__<repo>/<FEATURE-ID>.<sha>.json`, written only by the driver, exactly these 7 keys (plus the optional
`migrate_rerun`, only `"fail"` and only on a `fail` verdict: the second `app.migrate` run failed):

| Key | Value |
|---|---|
| `feature` | the feature id (must match the file name) |
| `sha` | 40-hex commit (must match the file name) |
| `scenarios_hash` | `sha256:` of the scenario doc without `approved` |
| `criteria_hash` | `sha256:` of the canonical base spec |
| `results` | 1-1000 of `{ id, covers, status: pass \| fail \| blocked, flaky }` |
| `verdict` | `pass` only when every result is `pass` and not flaky |
| `at` | ISO timestamp |

Reading is fail-closed: a symlinked dir or file, over 256 KiB, unknown keys, a mismatched feature or sha, or an inconsistent `pass` reads as no verdict. A verdict counts for a merge only when its `sha` is the PR head and both hashes equal values recomputed at that moment (`verdictMatches`).

## Symptom brief (what the builder sees)

Per failed or flaky scenario: `<covers IDs>: an endpoint returned an unexpected status or body` (`api`), or `<covers IDs>: a page did not show or do what was expected` (`ui`, with ` (<family>)` appended for a fixed family word only; see [UI scenarios](#outcomes-families-and-the-brief)). A line that would contain the canary or any scenario string (4+ characters, from setup, request, assertions, steps, expectations, or request body/header keys) becomes `behaviour does not satisfy <IDs>`, or is dropped. No scenario IDs, paths or data. Lines are deduplicated, sorted by IDs, capped at 50. A verdict with `migrate_rerun: "fail"` has exactly one line instead: `app.migrate fails when it runs again on an already migrated database`.

## `factory/verified`

On a pass the driver re-reads the stored verdict, checks the PR head is still that sha, posts commit status `factory/verified` = `success` (description "Hidden verification scenarios passed on this commit"), confirms it is visible, and adds `Verified: N/N scenarios at <short sha>` to the PR body. Branch protection must require this status, so a merge by any other route is refused by GitHub. **A plain commit status can be posted by anyone with status write access**, the builder's shell included if it had a token; only a required check bound to an expected source (a GitHub App) prevents that. The verdict file, re-checked by `deliver merge`, is the real authority.

## Anti-gaming checks (G1-G7)

Computed from `git diff` between the merge base of `origin/<base>` and the head (no code executed, added lines only): by the driver at built, on the built head, and again by `deliver merge` on the PR head, which must equal `ci_sha` (the commit CI and verification ran on).

| Check | Fires when | At built | At merge |
|---|---|---|---|
| G1 | a test file present on the base is modified or deleted | PR opened, then held at `pr_open` | hold |
| G2 | skips or focused tests added (`.skip(`, `.only(`, `xit(`, `xdescribe(`, `@pytest.mark.skip`/`xfail`, `@Disabled`, `t.Skip(` and dodges) | one builder fix attempt, then block | hold |
| G3 | stub markers in non-test, non-doc code (`NotImplementedError`, `unimplemented!(`, `todo!(`, `throw new Error("not implemented")`) | one builder fix attempt, then block | hold |
| G4 | protected files: test, build and workspace config; in `package.json`, the scripts the configured test commands can reach, lifecycle scripts, test-runner and workspace keys, non-registry dependency specifiers; CI config, `.product/delivery.json`, the Claude Code project folder `.claude`, the project adoption folder `.factory/`, `.mcp.json`, agent memory files (any case), `.gitattributes`, `.gitmodules`, git hook managers, `__mocks__/` and `patches/` folders, committed dependencies (`node_modules/`, `vendor/`), `go.mod` replaces | PR opened, then held | hold |
| G5 | a spec's criteria, edge-case, failure or HTTP-contract text changed (any spec on the base, plus this one) | PR opened, then held | hold |
| G6 | browser sniffing in non-test, non-doc code: `navigator.webdriver` (also bracket access), `HeadlessChrome`, `__playwright`, `__pwInitScripts`, `cdc_`, `userAgentData` with `brands` and `headless`, `headless` next to `userAgent` | PR opened, then held at `pr_open` | hold |
| G7 | environment sniffing in non-test, non-doc app or migration code: a `FACTORY_*` variable read (`env`, `environ`, `getenv` and similar before `FACTORY_`, shell `$FACTORY_X`, destructuring from `process.env`), `CI` next to `NO_COLOR`, an ephemeral-port compare (`port` against 49151, 49152, 32767 or 32768) | PR opened, then held at `pr_open` | hold |

G6 catches a feature that detects a headless browser to show the evaluator a different page. Legitimate uses are rare; a person releases the hold with `deliver retry --note`.

G7 catches code that detects the verification sandbox to behave differently under it. A plain `process.env.CI`, `PORT` or `DATABASE_URL` read is clean, and so is a number in a comment; a comment that itself reads `port > 49151` still fires. A port validator that compares against 49151 is an accepted false positive. It is a name scan (other evasions, such as building the name from parts, are not covered), not a claim to catch a determined builder. A person releases the hold with `deliver retry --note`.

Test files: `*.test.*`, `*.spec.*`, `test_*.py`, `*_test.go`, anything under `__tests__/` or `tests/`, plus `verification.test_globs`. A git failure or unparsable output throws, and a throw is a hold, never clean. A held feature is released only by a person at an interactive terminal (stdin and stdout must be TTYs): `deliver retry ID --note "<why>"`, bound to the held sha and G-ids ([states.md](states.md)). Out of scope (the hidden scenarios are the backstop): semantic stubs, dynamically built skips, lockfiles, dependency files other than `package.json`; the full list is at the top of `antigaming.mjs`.

## Criteria hash

`criteria_hash` covers the **whole** base spec text, canonicalised (LF, no BOM, trailing spaces trimmed, blank-line runs collapsed), except two mutable regions: the frontmatter `status` and `delivery` lines, and a `## Delivery log` section that is the last block of the file (heading plus table rows to the end). Any other edit, prose included, changes the hash. Residuals: extra blank lines or trailing spaces inside a code block are not hashed. HTML or CSS inside delivery-log rows is not hashed either; in renderers that keep `<style>`, such CSS can change how **earlier** sections of the spec display, so read a spec's raw text, not its rendering, when reviewing criteria.

Extraction of the IDs and the contract (for the lint) is best effort: items hidden with HTML-block or comment tricks can be missed (a coverage gap, never a hash bypass). Specs over 256 KiB or with a line over 10,000 characters are refused before parsing.
