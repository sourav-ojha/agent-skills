# agent-skills

Reusable, independently installable skills for AI coding agents. They follow the open [Agent Skills](https://agentskills.io) format, so they work in **Claude Code**, **OpenAI Codex**, and other hosts that read `SKILL.md`.

| Skill | What it does | Version |
|---|---|---|
| [`product-intelligence`](skills/product-intelligence/SKILL.md) | Understands your product, researches the market with cited evidence, finds and prioritizes opportunities, and writes implementation-ready feature specs, with human approval at every decision | 0.1.0 |
| [`feature-intake`](skills/feature-intake/SKILL.md) | Turns an idea, requirement, bug report or plan you already understand into one implementation-ready feature spec for the implementer and the delivery queue: reads the code read-only, checks readiness mechanically, and records your approval with a content hash; never writes application code | 0.1.0 |
| [`implementer`](skills/implementer/SKILL.md) | Implements an approved spec or a raw idea with architect, engineer, QA and reviewer roles chosen by size and risk: TDD, acceptance-criteria driven, tracked task ledger, parallel work on disjoint files | 0.1.0 |
| [`project-adopt`](skills/project-adopt/SKILL.md) | Onboards an existing repo onto the delivery factory: drafts the config from what the repo already has, classifies its written rules into mechanical, scenario-checkable or judgement (proposing gates), decides each repo-local skill, and writes a cited project profile for the builder; a helper validates it and writes a report with the accept commands; never writes application code or merges the draft | 0.1.0 |
| [`delivery-orchestrator`](skills/delivery-orchestrator/SKILL.md) | Works through your ready feature specs unattended, one by one: implementer on a branch, PR, wait for CI, squash merge, sync, next; stops on failing or missing CI, conflicts and risky changes | 0.1.0 |
| [`experience-audit`](skills/experience-audit/SKILL.md) | Audits your live web app in a browser for UX and layout problems, footer and navigation gaps, accessibility and technical SEO; every finding has a measurement or cited rule, severity, effort and root-cause group; you approve, then it writes fix specs for the implementer; read-only on the audited app | 0.1.0 |
| [`growth-strategy`](skills/growth-strategy/SKILL.md) | Plans organic growth for a website or product: technical SEO and analytics audit, keyword and SERP research with CSV export, communities, directories and backlinks, measurement plan and monetization (e.g. AdSense) readiness; every number has a source or is unknown; an independent reviewer challenges the plan; you approve a 90-day roadmap; never publishes or posts | 0.1.0 |
| [`skill-insights`](skills/skill-insights/SKILL.md) | Reads your session transcripts to show what each skill costs (tokens, time, errors), which installed skills you actually use, and what to improve; plus an `export` bundle of per-project run logs and agent self-reports; read-only and redacted | 0.2.0 |

**Guides:** how to use each skill, which to pick and how they combine: [docs/guides](docs/guides/README.md).

## Product Intelligence

**Why it exists.** Agents are good at building and bad at deciding *what* to build: they invent requirements, repeat competitor features without a user problem, and mix guesses with facts. Product Intelligence is a read-only product-strategy workflow with hard approval gates and an evidence standard, ending in specs an implementation agent can consume without inventing requirements.

**What it does**

1. **Understand** (`init`): inspects your repository (read-only), separates observed facts from inferences, assumptions and unknowns, drafts `.product/PRODUCT.md`, and waits for *your* approval.
2. **Research** (`research`): direct, indirect, open-source, emerging and adjacent competitors with source URL, access date, confidence and fact/inference/hypothesis labels. Stars are never treated as traction.
3. **Find and prioritize** (`opportunities`): connects each opportunity to a real user problem and business objective, scores it with a configurable weighted rubric, and caps the tier when evidence is weak.
4. **Review**: an independent reviewer sub-agent challenges the findings (or the run says plainly that it could not).
5. **Decide**: you approve, reject, defer, request research or modify, each recorded in a decision log.
6. **Specify** (`handoff`): 19-section specs with testable Given/When/Then criteria, only for approved opportunities.

It never edits application code, implements features, opens application PRs or deploys.

**Architecture** — agent-neutral core (method, schemas, validators, role definitions, helper CLI) + thin adapters (Claude Code, Codex). Approval gates, lifecycle, scoring and source protection are checked by a zero-dependency Node helper and validator, not just by instructions. The gates are tamper-evident rather than tamper-proof: an agent with a shell can still run the commands, so the real gate is you (see [usage](docs/usage.md#helper-cli)) Details: [docs/architecture.md](docs/architecture.md).

## Implementer

Takes a feature spec (for example from product-intelligence) or a raw idea and delivers it on a feature branch: the lead triages the work into
tiers T0-T3, uses only the roles needed, plans tasks as a dependency graph (`.implementation/<name>/tasks.json`, edited via `impl.mjs`),
runs independent tasks in parallel worktrees, enforces TDD and acceptance criteria, keeps tests few and valuable, and gates "done" on recorded
evidence. Claude Code only for now. See [`adapters/claude-code/README.md`](skills/implementer/adapters/claude-code/README.md) and
[`docs/superpowers/specs/2026-11-17-implementer-design.md`](docs/superpowers/specs/2026-11-17-implementer-design.md).

```bash
npx skills add sourav-ojha/agent-skills --skill implementer -a claude-code
```

## Install (only this skill)

```bash
# Claude Code and Codex, current project
npx skills add sourav-ojha/agent-skills --skill product-intelligence -a claude-code -a codex
# personal (all projects): add -g
```

Manual copy, release archive, optional native sub-agents, upgrade and removal: [docs/installation.md](docs/installation.md). Replace `sourav-ojha/agent-skills` with wherever you publish this repository.

## Use

```
Claude Code:  /product-intelligence init
Codex:        $product-intelligence init
Plain text:   "Understand this product and tell me who our competitors are"
```

Commands: `init` · `research` · `opportunities` · `feature <idea>` · `refresh` · `handoff` · `full`. Modifiers: `widen` (more candidate ideas), `override` (rerun even if fresh), `auto` (unattended `full` that stops once for your decisions). Walkthrough, artifacts, configuration and limitations: [docs/usage.md](docs/usage.md).

Output in your project:

```
.product/
├── PRODUCT.md           approved baseline (hash-protected, revision history)
├── opportunities.md     market landscape, registry, decision log
└── features/FEATURE-001.md
```

## Configuration

Optional `.product/config.json`: scoring weights and thresholds, source freshness windows, and model tiers per agent. Nothing is hardcoded to a model. See [docs/usage.md](docs/usage.md#configuration).

## Limitations

No background monitoring (freshness is checked when you invoke it); research is limited to what the agent can reach publicly; independent review needs a second agent; automated tests prove the artifact and gate contracts, not the model's judgement (live-run rubrics are in `tests/scenarios/`). Full list in [docs/usage.md](docs/usage.md#limitations-read-these).

## Validation

```bash
npm run check    # repo validator + test suite (Node 22+, no dependencies)
```

## Contributing and license

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/development.md](docs/development.md). MIT licensed, see [LICENSE](LICENSE). Prior art and attribution: [docs/architecture.md](docs/architecture.md#prior-art-researched-2026-11-16-ideas-only-no-text-or-code-copied).

## Your arsenal on any machine

Everything you rely on lives here and is tracked in [`skills.lock.json`](skills.lock.json): your own skills (`authored`), skills copied in
from your old global folder (`imported`), third-party skills vendored at a pinned version with their license in `third_party/` (`vendored`),
and tools only referenced (`external`). Which skills were worth porting was decided from real usage (`skill-insights`).

```bash
node scripts/skills.mjs bootstrap --scope user      # new machine: install our own skills into ~/.claude (--dry-run first)
node scripts/skills.mjs bootstrap --scope user --with-vendored   # also the vendored Superpowers skills (skip them if you run the plugin)
node scripts/skills.mjs status                      # local edits, missing items, lock problems
node scripts/skills.mjs check                       # newer upstream versions of vendored skills
node scripts/skills.mjs update <name> --ref v7.1.0  # show what upstream changed; add --apply to take it
node scripts/skills.mjs vendor <name> --repo URL --ref TAG --path P --license MIT   # pin a new third-party skill
```

Bootstrap adopts existing copies that are identical to the repo's, and never overwrites different ones it did not install (`--force` moves them to `.claude/.agent-skills-backup/`, outside the skills folder so they are not loaded twice). Vendored Superpowers skills are
installed under bare names (`brainstorming`, not `superpowers:brainstorming`; the lock records a transform that rewrites in-text references)
and do not include the plugin's hooks or agents. They are **opt-in** (`--with-vendored`) because the Superpowers plugin already provides them and each one adds description text to every session; installing both gives two copies.
With `npx skills add`, name what you want with `--skill`; do not install the whole repo.
