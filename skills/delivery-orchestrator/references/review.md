# Independent review (review.required)

Used when the config on the base branch sets `review.required: true`. `deliver merge` refuses until a passing verdict is recorded for the exact commit that passed CI. The verdict is recorded by the lead with `deliver reviewed`. It stores only the verdict, the commit and the round, not the reviewer's identity or report, and the queue file is writable by whoever runs the loop. So the gate stops a review being skipped by mistake; it does not stop a lead that skips it on purpose. It is not access control and does not replace branch protection. On a repository without server-side protection (for example a private repository on a free plan), add deny rules for the agent: no `gh pr merge` outside `deliver`, no push to the base or protected branches.

## The reviewer

A separate sub-agent in a fresh context. It is read-only: it never edits files, never pushes, never runs `deliver`.

It receives only:
- the feature spec (acceptance criteria, scope) and the PR number or the diff against the base branch;
- the project's own rules files (agent instructions, lint and style config);
- the commit sha to review.

It does not receive the implementer's summary, ledger, or any claim that tests pass. It checks the code and runs the project's own test command itself where it can. A "tests pass" statement from anyone else is not evidence.

If a code-review skill is installed (for example `pr-review-orchestrator`), use it for the reviewer session. Otherwise give the reviewer this brief: find bugs that make the code fail its acceptance criteria, regressions, security problems on a trust boundary, missing error handling on a real failure path, and tests that cannot fail (assert nothing, copy the implementation, mock the thing under test). Skip style.

## Verdict and findings

Report only findings you can point to: file, line, and the evidence (the code path or the failing command). Drop anything you could not verify.

| Field | Values |
|---|---|
| `severity` | `critical`, `high`, `medium`, `low` |
| `confidence` | `high`, `medium`, `low` |
| `file`, `line` | where |
| `title` | one line, what is wrong |
| `evidence` | what shows it |

- `pass`: no `critical` or `high` finding with `high` or `medium` confidence, and every acceptance criterion has code and a test that would fail without it.
- `fail`: otherwise. Put the actionable findings (the ones to fix) in `.delivery/findings-<id>.json` as a JSON array of the objects above, at most 50. `low` severity or `low` confidence findings go in the PR as a comment, not in the fail list.

## Loop limits

- `review.max_rounds` (default 2) fix rounds; the third failing review holds the feature for a person.
- The same findings (same file and title) reported twice in a row hold it: the fix did not address them.
- A hold is released by a person with `deliver retry <ID>`, which also resets the review rounds.

## After a fix

Review the new head from scratch with a new reviewer session. A verdict for an earlier commit never carries over, and the reviewer does not get the earlier findings as a checklist to tick off; it re-reviews, then confirms the earlier findings are gone.
