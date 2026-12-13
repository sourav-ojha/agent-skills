# Feature states

```
queued ──next──► building ──built──► built ──pr──► pr_open ──ci──┬─ passed ──► ci_passed ──merge──► merged
   │                │                  │            ▲  ▲          ├─ failed ──► ci_failed ──fix──► fixing ──push─┘
   │                └───── blocked ◄───┘            │  │          └─ none/timeout (stays pr_open; "none" stops the run)
   └── skipped (dependency blocked or skipped, or by hand)│  └── stale / behind: merge sends it back to pr_open
                                                    └── ci_passed ──hold──► awaiting_human (a person merges it)
```

| State | Meaning | Next command |
|---|---|---|
| queued | waiting its turn, or waiting on a dependency held for a person, directly or through another waiting feature (`status --json` lists these under `waiting`; `skip` the held feature to skip them instead) | `next` |
| building | branch created, implementer working | `built ID` |
| built | commits and `delivery: complete` verified | `pr ID` |
| pr_open | PR open, CI not yet passed | `ci ID` |
| ci_failed | a check failed | `fix ID` (while rounds remain) or `block ID`; the factory driver holds it (`no_progress`) when the same checks fail again after a fix round |
| fixing | fixing CI on the same branch | `push ID` |
| ci_passed | the head commit passed CI (or `--no-ci` and none exist) | `merge ID`; with `review.required`, first `reviewed ID` (a fail moves it to `fixing`) |
| verified | the verification gate passed for the head commit and `factory/verified` was posted (set by the factory driver) | `merge ID` |
| verify_failed | the verification gate failed | `fix ID` (shares `max_fix_rounds` with `ci_failed`) or `block ID`; held (`no_progress`) like `ci_failed` |
| awaiting_human | held: not authorised, T3, CI/ownership files touched, branch protection, no CI evidence | a person acts; a PR they merge is noticed by the next `next`; for CI evidence, `retry ID --checks ...` or `--no-ci` |
| blocked | could not be delivered; work stashed, base checked out | `skip ID` or fix by hand |
| merged / skipped | terminal | |


Stale branches in `next`: when the feature's branch name already exists locally with other commits, `next` stops if an open PR comes from it (merge, close or skip it). With no open PR the old branch is renamed `<branch>-old-<sha7>` (kept, never deleted) and the feature starts clean from the base. If `origin` still holds a branch of that name (a closed PR leaves it), the new branch gets the next free name (`<branch>-2`, up to `-9`) so the push is not rejected; either change is reported in the feature's `note` (`next` and `status --json`).


Review gate (`review.required`): `reviewed ID --verdict pass|fail --head SHA [--findings F]` works only in `ci_passed`, for the commit that passed CI. A pass is stored on the feature and `merge` accepts it only while it matches `ci_sha`. A fail needs a findings file (see [review.md](review.md)) and moves the feature `ci_passed` to `fixing` (then `push`, CI, a new review), at most `review.max_rounds` times. The same findings twice in a row, or one round too many, park the feature in `awaiting_human` with `hold_kind: review`; `retry ID` releases it and resets the review rounds. A merge without a matching pass is refused with an error (the state does not change), not held.
Verification transitions: `ci_passed` → `verified` or `verify_failed`; `verify_failed` → `fixing` or `blocked`; `verified` → `merged`, `pr_open` (stale head), `awaiting_human` or `blocked`.

`merge` accepts `verified`. It accepts `ci_passed` only while `verification.required` is false in the config committed on `origin/<base>` (read at merge time; the copy in the queue file is never used). T3 work merges only with `--merge-t3` or `merge.allow_tier3` **and** a passing verdict for the exact head commit; without a verdict it is held for a person in every mode.

A feature held by an anti-gaming rule (`hold_kind: antigaming`) is released with `retry ID --note "<why>"`, run by a person at an interactive terminal (refused when stdin or stdout is not a TTY): the note is recorded as `override_note` and the feature returns to `pr_open`. Without `--note` the retry is refused. CI holds retry as before.

`hold ID --reason R [--kind K] [--sha S --ids G1,G4]` parks a feature in `awaiting_human` for the factory driver (exit 2). It works only from a trusted queue under `FACTORY_HOME` and only from a state that can go to `awaiting_human`; `--kind antigaming` needs `--sha` and `--ids`, which become `hold_sha`/`hold_ids`. The driver writes three transitions to its queue directly (`ci_passed` → `verified`, `ci_passed` → `verify_failed`, and the reopen to `pr_open`); none of those writes a run record. Crash and resume rules: [factory-driver.md](factory-driver.md#resume-rules).

Budget holds (run control): `building` and `fixing` may also go to `awaiting_human`, only through `hold ID --reason R --kind budget` (any other kind from those states is refused, and the driver's own `hold` actions there still stop the run with an attention entry). The feature records `hold_kind: budget` and `budget_hold: { from: <state> }`. `unhold ID --to building|fixing` (driver only, a queue under `FACTORY_HOME`) resumes it: it requires `awaiting_human` with `hold_kind: budget`, clears `budget_hold` and `hold_kind`, moves to `--to`, and sets `interrupted: { kind: budget, step: build|fix, ts }` so the driver restarts that step. Dependents of a budget-held feature, like those of any `awaiting_human` feature, wait as `queued` (they are not skipped), so releasing the hold or merging the PR lets them proceed in the same run. Phase 1b: `ci_passed` may also be budget-held (the verification cap); `unhold ID --to ci_passed` moves it back with no `interrupted` mark. An evaluator hold (`hold_kind: evaluator`, a ui run that faulted twice) is released with `deliver retry`; the driver blocks a feature at its second evaluator hold.

Convergence stop (Phase 4): `ci_failed` and `verify_failed` may also go to `awaiting_human`, only through `hold ID --reason R --kind no_progress` (any other kind from those states, `budget` included, is refused). The factory driver records a failure signature at each CI failure and failed verdict in `fail_sigs` (at most 4 entries of `{ sig, round, items }`: `sig` is `ci:` or `verify:` plus 16 hex of the sha256 of the sorted, de-duplicated items; `round` is `fix_rounds` when it was seen; `items` are the cleaned failing check names, or `<scenario id>:<family|fail|blocked|flaky>`). When the last two entries have the same `sig` and a fix round ran between them (`round` grew), and rounds are still left, the driver holds the feature (`hold_kind: no_progress`, reason `CI|verification failed the same way after fix round <n>: <items>; a person looks at it`) instead of starting another round; an exhausted round cap still blocks first. A changed set of failing checks or scenarios (one of two checks fixed, another family) is progress. Only allow-listed check names (see [run-control.md](run-control.md#attention-and-notifications)) are kept in `items` and shown, the rest counted in `hidden`; the signature covers every cleaned name, sorted before any cap. A flaky scenario is its own item (`<id>:flaky`). A malformed `fail_sigs` (an old or hand-edited queue) never converges. A convergence hold counts toward the circuit breaker (`limits.max_failures`) like a blocked feature, so a failure every feature shares still stops the run; other holds end the streak as before. `retry ID` releases the hold and empties `fail_sigs`: the feature goes to `pr_open`, CI runs again and the fix loop continues with the rounds it has left.

The helper refuses any other jump (for example `queued` → `merged`), so the file cannot claim a merge that did not go through the merge command.

## Things the helper checks for you
- `built`: on the feature branch, clean tree, at least one commit ahead of the base, spec `delivery: complete`, tier known.
- `ci`: reads `gh pr checks`, with the PR head read before and after so checks of an older commit are never credited to a newer one. Any failed or cancelled check fails the feature. A pass needs every **required** check (from branch protection) or every `--checks` name to be reported and passing; a passing lint or secret scanner alone is not proof of tests and stops the run as `unconfirmed`. `factory/verified` is not waited for here (it is posted only after CI passes); `merge` requires it through branch protection.
- `merge`: PR open, from this repository (not a fork), right head and base branches, no auto-merge or queue, the head commit equals the commit CI passed, GitHub says it is mergeable (`UNKNOWN` is retried, `BEHIND` updates the branch at most twice). CI and ownership files are recomputed on that exact commit with renames included. The merge is `gh pr merge --squash --match-head-commit <sha>`: if anything was pushed after CI, GitHub refuses. The result is then verified on GitHub, so a gh error after a completed merge, or a crash before the state was saved, is recorded correctly. The remote branch is deleted by the helper, best effort.
