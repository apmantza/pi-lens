# Fixer hand-back template

The fixer contract starts every hand-back from this file (`docs/pi-lens-fixer.md`, "Handoff"). Copy the lines from `ORCHESTRATOR SUMMARY` to the end into the hand-back file the brief names. Replace each `<...>` with a value from the run. A whole-value placeholder (`<...>`, `n/a`, `tbd`, `todo`), an empty value or a line in another form refuses the hand-back.

Rules the lines do not show:

- The summary holds 30 lines or fewer. Scope growth and decisions come first.
- A key with nothing to report reads `<Key>: none: <reason of 12 or more characters>`. `Own CI:` has no `none:` form.
- An `Acceptance:` line reads `met:` or `not met:`. A `not met` line under `Closes` means the PR does not close the issue. Change that line to `Refs` and name the remainder.
- `Own CI:` names the head you pushed and copies the one `ci-verdict` read after the push. Pending is a valid report. Exit 1 or 2 also takes `not-caused: <RED-ON-BASE evidence>`. Exit 64 (usage) or 70 (transport) means the read reached no CI state: copy the line and add `pending: <the run id or the gating checks>`.
- The `Guards:` lines are the source of the PR body's mutation rows. The body keeps one summary row per guard and does not repeat the transcripts.

ORCHESTRATOR SUMMARY
PR #<N> or branch <name>, round <r>, head <full sha>. Route: <review | verify | merge on green | none: <reason>>.
Scope growth: <each change the brief did not ask for, or "none: <reason>">.
Decisions: <each default you chose, and each brief line you read a particular way, with its reason>.
Findings: <one line for each finding id the brief names: fixed | not fixed | withdrawn (why)>.
Change: <what the diff does now, in two or three sentences>.
Ran: <each suite or probe with its count, and one quoted result line>.
Skipped: <each skipped check, environment block or unrun probe, or "none: <reason>">.
Does not prove: <one clause for each check cited as proof>.
CI: <head sha> | <the ci-verdict line as printed, or pending: <rows>>.
Decide: <what the orchestrator must decide: merge order, deferred scope, follow-up issues>.
Report: <path of this file>.

## Self-attack
Guards: <site> | mutation: <what> | red: <N> failed (`<failing test title>`)
Acceptance: #<N> <criterion> | met: <evidence>
Acceptance: Refs #<N> | remaining: <...>
Siblings: grep: <cmd> | found: <...>
Fail closed: <gate> | inputs: <...> | result: <...>
Own CI: <head sha> | ci-verdict: exit <N> (<kind>)
Platform: <...> | exercised: <...>
