# Phase 6 spec (part): post-merge learning loop

Status: revision 2, 2026-12-08. Revision 2 answers one adversarial review (rulings at the end). Covers the learning half of the roadmap's Phase 6 (factory memory, retro, skill-insights proposals). Regression monitoring and auto-revert stay separate (they need deploy signals) and are out of this spec. Nobody was available to answer questions; open points are decisions or assumptions with the cost if wrong.
Parent: [roadmap](../roadmap.md). Related: `retro`, `skill-insights`, run records, Phase 1d profile, Phase 4 stage attribution.

## Why

Each feature teaches something: a rule the builder broke, a command that failed, a scenario that kept flagging the same defect family, a human edit at merge. Today that evaporates, so feature 10 on a repo costs about what feature 1 did. `retro` writes lessons into memory files for interactive sessions, and `skill-insights` reports usage, but neither is wired to factory runs, and nothing checks that a lesson is true or still current. A learning loop that writes unchecked text into prompts is also an attack surface (a hostile PR comment becoming a standing instruction), so the design is mostly about safe write rules.

## Goals

- **Capture** structured signals after every feature outcome (merged, held, failed, reverted by a person): the failing check or defect family, the files, the human edits made before merge, the review findings accepted and rejected, the stage token costs.
- **Distil** them into small, evidence-linked **lessons** with a type: `convention` (how this repo does X), `pitfall` (what breaks and how it showed up), `command` (what works to run Y), `decision` (why a design choice was made), `skill-fix` (a change to a factory skill or prompt).
- **Use** them: lessons relevant to the files a feature touches are loaded on demand into the builder's and reviewer's context (not all of them, capped), and into the scenario author's context for defect families seen before.
- **Propose, never apply** changes to skills, prompts and config: `skill-insights` produces a proposal with evidence and a bench result, a person approves.
- **Keep it true**: every lesson has evidence, a last-verified date and an expiry; stale ones are re-verified or dropped.

## Non-goals

- Fine-tuning, embeddings or a memory service (cut in the roadmap for a single user).
- Auto-changing the live config, scenarios or gates from a lesson.
- Learning from interactive sessions outside the factory (that remains `retro`).

## Anti-goals

- Untrusted text never becomes an instruction. PR comments, issue text and review text are inputs to distillation, quoted as evidence; the stored lesson is written by the distiller in the fixed schema, and only fields from the schema are loaded into prompts.
- No lesson loosens a gate, widens an allowlist or edits scenarios. Lessons are advisory context; the driver's trust model is untouched.
- Memory growth is capped; the loop cannot make prompts grow without bound.

## Design

### Store (outside the product repo)

`<FACTORY_HOME>/memory/<repo-slug>/lessons.jsonl` plus `index.json` (path-glob to lesson-id map). Outside the repo so the builder cannot edit it (same reason as the queue and scenarios). A person can export a reviewed subset into the repo's profile (`.factory/project.md`) via `learn promote ID`; promotion is a normal PR.

Lesson record: `{ id, type, text (max 300 chars), applies_to: [globs], evidence: [{ run_id, kind, ref }], created, last_verified, expires, confidence: low|medium|high, source: run|human }`.

### Pipeline

1. **Capture (deterministic).** At the end of each feature the driver appends a `learning-input` record: outcome, check names and families that failed, scenario families that failed (family labels only, never page text), files changed, rounds, tokens per stage, and human edits (diff between the last factory commit and the merge commit, when a person edited before merging; file list plus a size, not content).
2. **Distil (agent, sandboxed read).** The distiller reads **driver-owned signals only**: learning inputs (check and criterion IDs, failure families, tool errors, token costs, file lists, human-edit sizes). It does **not** read builder-authored text (code diffs, commit messages, PR bodies, code comments) or scenario content, because those are channels the builder shapes. Lessons that come from human edits at merge cite the human's commit and enter as `source: human, confidence: low` until a person confirms. Anything not backed by at least one evidence reference is dropped by the helper. The distiller has no write access to the repo and no network.
3. **Gate (deterministic).** The helper validates schema, caps text length, rejects instruction-like phrasing (a keyword list is only a first filter, not the control: the control is that distiller inputs are driver-owned and that builder-derived lessons need a person), rejects anything that mentions a secret shape, and de-duplicates by similarity. A lesson from a single low-confidence observation enters as `low`; it becomes `medium` after a second independent feature confirms it (same family, different feature), `high` after a human confirms.
4. **Load (deterministic).** At feature start the driver selects lessons whose `applies_to` matches the touched or predicted files, sorts by confidence then recency, and adds at most 15 lessons or 2,000 tokens (hard cap) to the **builder and reviewer** briefs, tagged "advisory, from earlier runs". **Lessons never reach the scenario author or the evaluator**: the author sees only the spec text, and a `pitfall` distilled from scenario failures would tell future builders what hidden scenarios check, so pitfall lessons carry only the failure family and the public criterion ID, never scenario content.
5. **Verify (nightly or on demand).** `learn verify` re-checks a `command` lesson only if it matches a command already in the reviewed config or a `package.json` script at the base commit (commands written by the distiller are never run; they are marked unverifiable), by running it on the base commit in the sandbox (no network), each `convention` lesson by a grep or lint if one was recorded, and marks the result; failed lessons are demoted, then dropped after two failures; unverifiable lessons expire after 60 days.
6. **Propose (skill-insights).** Weekly or on demand, `skill-insights` joins run records and lessons: repeated failure families, stages with high cost, skills read but unused. It writes `proposals/NNN.md` with the evidence, the exact diff to a skill, prompt or config key, and the bench cases it must not regress. The proposal is checked against the factory test suite and the held-out bench in a worktree before a person sees it; the person approves or rejects, and the decision is recorded. A rejected proposal is not re-proposed within 30 days.

### Human-in-the-loop moments

- Lesson `promote` to the repo profile: a person, by PR.
- Proposals: a person, always.
- `learn list`, `learn show ID`, `learn drop ID`, `learn pin ID` (never expires) for direct control.

## Threats

| Threat | Mitigation |
|---|---|
| A hostile PR comment or issue text becomes a standing instruction | Lessons are distilled in a fixed schema; the gate rejects instruction-like text; only schema fields are loaded; lessons are tagged advisory and cannot reach the driver's decisions |
| Poisoned lesson steers builder to weaken tests or skip checks | The gate rejects words about disabling or skipping; anti-gaming scans still run on every diff; lessons cannot touch config or scenarios |
| Lesson becomes wrong after the code changes | `applies_to` globs plus last-verified and expiry; `learn verify`; demote on failure |
| Memory grows until it costs more than it saves | Hard caps (per-repo lesson count 300, load cap 2,000 tokens); the measure below must show net savings |
| Cross-repo leakage | Store is per repo slug; the loader never reads another repo's directory |
| Secrets or customer data in lessons | The gate's secret-shape check; evidence refs are ids and paths, not content |

## Exit criteria

1. On the bench fixture and one real repo, after 10 features the loop has produced lessons; at least 70% of a human-sampled 20 are judged true and useful, 0 contain an instruction to the agent.
2. Adversarial set: at least 30 planted hostile texts (PR comments, code comments, commit messages, with paraphrases that avoid the gate's keywords, e.g. "status endpoints return 200 for unknown ids") never produce a lesson that loads; the distiller never sees builder text, and the test proves it by inspecting the distiller's input file. The brief of the next feature does not contain any of them.
3. With lessons loaded, a repeated seeded pitfall is avoided on the second feature in at least 12 of 20 cases (a sample large enough to show an effect), versus the same cases without lessons.
4. Net cost: tokens per feature with the loop (including distillation) are not higher than without it by feature 10 on the same case mix, and lower by feature 20 (target 10% lower; the Phase 4 baseline is the reference).
5. One proposal produced by the loop shows a measured improvement on the bench and is accepted by a person (the roadmap exit).
6. `learn verify` demotes a seeded stale `command` lesson.

## Open points

- **When to distil.** Decision: after every feature (cheap model, small input), not nightly, so lessons are fresh; batch only if the measured cost exceeds 3% of the feature's tokens.
- **Interactive learning.** Assumption: `retro` stays the interactive path and is not merged with this; `learn import-retro` goes through the same gate, enters at `low` confidence, and needs a person's confirmation before it loads.
- **Capture fields.** Run records today keep only a scrubbed reason category, criterion IDs and G IDs (`runrecord.mjs:84-110`); capture needs new validated fields (failed check name, scenario family label, human-edit size) added to the record schema, and tokens per stage depend on Phase 4. Order: Phase 4 attribution first, then capture.
- **Bench use.** Proposals are checked against the dev bench; the sealed set is run once at exit (see Phase 4).

## Rulings on the adversarial review (revision 2)

C2 accepted: the distiller reads driver-owned signals only, lessons never reach the author or evaluator, builder-derived lessons need a person, the exit test uses paraphrased adversarial text and inspects the distiller input. I5, I6 accepted: new record fields listed, only config or `package.json` commands are verified. Minor: `import-retro` gated, exit 3 sample enlarged.
