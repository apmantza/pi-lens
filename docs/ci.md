# CI workflows, gates and caches

The CI facts an agent needs when it edits a workflow, a required check, a cache
or a CI-facing script. `AGENTS.md` "Commands and gates" keeps the commands and
the rules an agent obeys, and points here for the rest. Where a paragraph names
a test, that test is its enforcer. Bot-opened pull requests are in
`docs/ci-bot-pr-checks.md`.

## Jobs and required contexts

The advisory lint tools are steps of one `Lint (advisory)` job, except oxlint,
which has its own `oxlint (advisory)` job. The PR
title and close-keyword checks are steps of one gating `PR metadata` job.
`actionlint` and `markdownlint` share one gating `actionlint & markdownlint` job,
and `Lint & type-check` also runs the format check, knip and
`depcruise:check`. Both feed `CI gate`. The changelog check is a step of
`Changed files`.
`ci-infra-kill-rerun.yml` has no `pull_request` trigger, so its jobs post no
skipped rows on a PR. `ci-verdict-labels.yml` clears stale labels when GitHub
requests a CI run for a same-repository PR; like `ci-infra-kill-rerun.yml`,
it runs on `workflow_run`, so it posts no skipped check on a fork PR.

CI cost gates (#3801). `Prove diff`, `Changed tests shuffled` and `Diff
coverage`, all advisory, run only on the head that is ready to merge (#5182; see
"The final checks"). The old `heavy-gate` job, which polled for the gate, is retired (an older head's
`Heavy advisory gate (advisory)` row still classifies as advisory by its suffix
and never gates). CodeQL runs only in `codeql.yml`, once a day on a
schedule and on dispatch, with no master-push or pull-request run, so a new
alert surfaces on master up to a day after its change, not on its PR. A
docs-only pull request (root `*.md`, `docs/**`, `.changelog/**` and
nothing else, classified by `scripts/ci-changed-files.mjs`; every doubt runs the
full suite) skips no test job: the Unit shards and every
other test job always run, because a docs edit can red tests outside tests/config
(`docs/public-api-stability.md`, `docs/*_rules_catalog.md`). The one exception
is the `Install test` legs: outside `INSTALL_PATHS` in that script
they report success without installing — except the macOS leg when it runs on a
pull request that changed a `HOT_PATH_PATHS` path, which installs for the APFS
anchors pair (a recorded anchor failure reds that leg through the
pair's evaluated floor, #6413; ci-verdict gates it, `CI gate` does not). The pair otherwise runs on non-pull_request
events.

The macOS leg and runner capacity (#6483, #3801). `CI gate` needs the Linux and
Windows `Install test` legs, not `Install test (macos-latest)`. That leg is the
job `install-test-macos` in `ci.yml`, with the same check name and the same
steps (a YAML anchor). macOS machines were missing on 29 of 79 pull requests
and 14 of 38 pushes, and the 74 legs that ran found no failure, so:

- A pull request runs the leg only when it touches `MACOS_PATHS` in
  `scripts/ci-changed-files.mjs` (install, process and startup code, and the
  test files the leg runs). An unreadable or capped file list runs it.
- A push to `master` runs no macOS leg, in `ci.yml` or in `install-smoke.yml`.
- `install-smoke.yml`'s nightly (and a dispatch of it) runs the leg through the
  job `macos-nightly`, which calls `ci.yml` with `macos_only`, beside its own
  macOS `pi-load` and `mise-repro` cells. `notify-install-smoke-drift` reruns a
  leg no machine took once; the next night tries again.
- A skipped leg is not a pass: ci-verdict prints `Untested on macOS: Install
  test (macos-latest) (skipped; it runs nightly)`.
- `node scripts/last-macos-pass.mjs` prints the date and commit of the last
  nightly pass. It exits 0 within three days, 1 when older or absent, and 2 when
  the runs cannot be read. It warns; it does not block a release.

`scripts/ci-verdict.mjs` judges the leg (`CAPACITY_LEGS`), and the macOS cells
of `install-matrix.yml` by the same rule. A leg that failed on a runner is gating red, and a running one is
pending. A job that hits `timeout-minutes`, or is cancelled, on a runner
concludes `cancelled` and holds as pending. A queued leg, or one GitHub
cancelled because no runner took it, does not hold: the verdict is whatever the
other checks give, with the line `Untested on macOS: Install test
(macos-latest) (queued|no-runner)`. A red on a runner in any run or attempt on
the head holds it, unless a newer run or attempt on the same head passed; a
queued or no-runner one never answers a red. When another install leg ran and
the head has no macOS check-run, ci-verdict prints `Untested on macOS (no check
ran)`. Do not rerun or admin-merge for an untested leg. Evidence that cannot be
read stays pending. The REST fallback reads no job evidence, so it stays
pending too. Branch protection and auto-merge do not wait for this leg: only
ci-verdict does.

`Strict install (cold npm cache) (fast-fail)` is
a job in `strict-install.yml` (#5002), its own workflow with no `pull_request`
trigger, so a pull request shows no skipped row for it. The job runs on a
push to `master` and on manual dispatch, not on the workflow's nightly
schedule (that schedule runs only the latest-host drift lane). The bot
dispatch of `ci.yml` does not run it. A
pull request that changes the manifests still gets a strict install through
`install-cells.yml`'s `npm-strict`, which `install-smoke.yml` calls. ci-verdict reads the row as a non-required,
non-advisory row: absent on a pull request, and a manual dispatch on a branch
reads as advisory unless the PR author is a bot (#4090, #5062).

On a pull request, `TLA+ models`
model-checks only when `formal/` (or its checker, the classifier, the shard
packer or ci.yml) changed, but not for
`formal/coverage-map.json` or `formal/switch-pins.json`, which it never reads:
its shards skip at job level as `TLA+ checks`. The shards check only the
`formal/<folder>/` folders the diff moves (`formal_dirs`,
`check-tla-models.mjs --dirs`). A cost-table change adds the folders of its
added, removed or changed `files` and `states` rows; an unreadable side or a
change outside those rows (`sources`, the run ids, excepted) checks every
model. A change to the checker, the classifier, the shard packer, ci.yml, or any
other kind of file under `formal/` also checks every model (#5182). A master push model-checks only when its own range changes `formal/` or what runs
it (`changes` passes `--before` and `--after`, #3878); `tla-nightly.yml` runs
every model nightly and reports note-only drift. Every other event, and a push
whose range cannot be read, model-checks (`changes` sets `formal=true`). A
REQUIRED job never skips at job level: ci-verdict and the merge train demand a
literal `success`. Implicit `success()` reads every ancestor, so a job behind a
skippable ancestor skips even when its direct needs are green.

`Unit tests` and `TLA+ models` are the shard aggregates. Each starts only when
its shards are not all green, and then its verdict decides (#5182). On green
shards it skips and `CI gate` reads the shards itself. Neither is a required
check.

## One required check (#5505)

`CI gate` in `ci.yml` always runs, even after a failed or skipped dependency.
It checks the classifier, changelog, linters, format, knip, latency, production
build, install matrix, Windows tests, and the Unit and TLA+ shards. A shard set
passes when it is green or its aggregate is green. The only shard set that may
be missing is TLA+, when classification succeeds with `formal=false`. On a push
to `master` that relies on a pull request run, it checks only the jobs that still
run (next section). The nightly p90 report follows the same
`needs` graph to measure each job against its own timeout. It names each job,
matrix leg, or shard that had no timing sample, except an aggregate that
skipped on measured shards.

`Hot-path latency` replaces `Hot-path latency (advisory)`. It reports success
without timing only when `changes` reports `hotpath=false` for a PR or push.
A dispatch or an unreadable range runs the comparison against `HEAD^1`.

The maintainer first verifies a green `CI gate` on a real PR. Require that
context on `master` before removing any of the old ten. The old latency name
will stay absent on the rollout PR until protection drops it. Refresh older
PRs against the new workflow before merging. `BRANCH_PROTECTION_CONTEXTS`
(`scripts/lib/ci-checks.mjs`) names the target and fallback, not a settings
change. `ci-verdict` checks live protection and the PR rollup. It also checks
non-advisory rows outside CI, including PR metadata and install smoke.

## A push to master that a pull request already tested

A push to `master` does not repeat the tests when a pull request run passed on
the same code (#3801). The job `reuse-pr-run` decides with
`scripts/reuse-pr-run.mjs`. The code is the same only when the two git tree ids
are equal. A run counts only when all of this holds; anything else, and every
failed read, runs the full CI:

- The pushed commit is a merge, and the run is a `ci.yml` run of the merged head.
- The event is `pull_request`, and the branch is in this repository. A fork's
  run and a dispatched run never count.
- The run is on its first attempt. A rerun never counts, finished or not.
- `CI gate` is green, so each job that the push would skip passed. Every other
  job is green too. `Unit tests`, `TLA+ models` and `TLA+ checks` may be skipped,
  as on any green run.
- The run may still be open: the macOS leg is not read.
- The run recorded the commit it tested, and that commit has the pushed tree.

GitHub's run object names only the pull request's head, not the merge commit
that the run tested. So `Changed files` has a step named `Tested commit <sha>`.
No checkout in `ci.yml` sets `ref`, so every job tests that commit. A rerun of a
pull request run therefore tests the old merge commit; push, or update the
branch, to test against the new base. Equal trees also mean equal workflow
files, because a `pull_request` run takes `ci.yml` from its merge commit.

A push that relies on a run still runs `Changed files`, `actionlint &
markdownlint`, the Linux and Windows `Install test` legs and `CI gate`. The install legs do
their full work on a push, on a manual run, and on a pull request that changes
an install path (`INSTALL_PATHS` in `scripts/ci-changed-files.mjs`), and `actionlint & markdownlint` saves the cache
that pull requests restore. `reuse-pr-run` itself fills the npm cache of the
Unit shards after a lockfile change. The job summary names the run and links it.

Such a master run has no Unit, Windows, TLA+, lint or build result of its own.
Read them from the run it names: its `Reuse a pull request run` job has a step
`Reused run <id>`, and `reusedRunId` reads it. `scripts/check-ci-job-p90.mjs`
does this. The nightly test history already collects the artifacts of pull
request runs. To force the full suite on `master`, dispatch `ci.yml`.

## A newer push to master stops the older test run

`test` and `unit-tests-windows` in `ci.yml` share one concurrency group per job
(and shard) for first-attempt pushes of `master`'s head, so a newer push
cancels the older run's jobs (#3801: 10 of 19 full runs were overtaken). Nothing else
cancels: not the workflow, not `reuse-pr-run` or `actionlint & markdownlint`
(they fill caches), and not the release. A rerun, a pull request and a dispatch
each get their own group.

If a test job is stopped before its tests finish, `Unit tests` and `CI gate`
of that commit conclude failure, and `scripts/ci-verdict.mjs` reports
`cancelled` (pending). A shard stopped after its tests passed still counts as
passed (#4672). `scripts/reuse-pr-run.mjs` reads pull request runs only,
`scripts/check-ci-job-p90.mjs` drops a job cancelled before the warning line
of its cap, and the test history has no result file from a cancelled shard. A
newer push that reuses a pull request run cancels nothing, and that run is its
result.

GitHub orders a group by when a job starts waiting, not by push order. So the
last step of `reuse-pr-run` reads `master`'s head, and only the run of that
commit joins the shared group. An older run that is slow to get there, or a run
whose read failed, gets its own group and runs in full. What remains: a push
that lands between that step and the test jobs' start, whose jobs start first,
is cancelled by the older run. That commit reads cancelled, never green;
dispatch `ci.yml` to test it.

## The final checks

`final-checks.yml` holds `Prove diff`, `Changed tests shuffled` and `Diff
coverage` (#5182). They judge a finished diff, so they run once, not on every
push. The label `ci:final` starts them on the current head. The label can stay on
the PR: a push does not start them, and to start them again you remove it and add
it. The land tooling does this after a green `CI gate`. By hand:

```sh
gh pr edit <n> --remove-label ci:final
gh pr edit <n> --add-label ci:final
```

On a fork PR the run can need an approval, like each run of a fork. The checks
test the merge commit of that moment and are listed on the PR head.

A head without a result has not passed. The rows can be absent, or `skipped`,
`cancelled` or `timed_out`; `ci-verdict.mjs` names each such check on its `No
result on this head` line. The exit code does not change, because the checks are
advisory. Any other label also starts the workflow, but then its jobs are
skipped and are listed under a raw name, `${{ matrix.check }} (advisory)`.

## The 15-minute limit

A PR run reaches `CI gate` within 15 minutes when runners are free (#5182). The
final checks start after that and take up to 14 minutes. Each job has a
cap of 14 minutes, or 13 when `CI gate` waits for it. A job that reaches its cap
is cancelled, and `CI gate` reads that as a failure, not as a pass, unless every
gating step of that Unit or TLA+ shard had already succeeded (#4672).
`tests/config/pr-ci-time-cap.test.ts` checks the caps in every workflow a pull
request starts. When a job comes near its cap, split it or cut its work.

The limit does not cover time in the runner queue, and it adds up only while the
short jobs before and after the shards (`changes`, `CI gate`) take seconds, as
they do now. The account runs 20 jobs at once, and `ci.yml` asks for 13 at the
start. The queue model of #5182 puts two simultaneous runs at a median of 12
minutes and three at 13, with one in three of those over 15. The Unit shards are
about four fifths of the gating work, so only a shorter suite moves that.
`prod-install-build` and the `install-test` legs wait for `changes` for this
reason alone: the shards then ask for runners first.

## The Windows unit leg

The Windows unit leg (`Unit tests Windows`, job key `unit-tests-windows`) GATES
by maintainer decision on 2026-10-17: it runs the real `win32` gates, and
advisory reds were waved through (the incidents are in `HISTORY.md`). It
therefore starts on every event like the Unit shards, and skips only on a push
to `master` that relies on a pull request run. `CI gate` requires it. Its population is every `process.platform`
Windows gate, `tool-cwd`, the `tests/config/*` files that mention `win32` or
`process.platform`, and the shrink-only `WINDOWS_LANE_ADMISSIONS` rows
(`scripts/lib/win32-gate-population.mjs`). The admissions keep the install-policy
regression and the hygiene owner even without a platform token. All config tests
still run on Linux. A failed or under-executed subset
reds the job, and no step of it is `continue-on-error`. The tmp-fixture
hygiene census asserts on every lane, `win32` included, and its teardown
prints `verdict=asserted`. A census a lane declines still leaves a record:
it prints `verdict=declined`, so a quarantine shows in the log.

On a pull request the same enumeration step also adds every `tests/**/*.test.ts`
file the diff against the merge base adds, changes or renames (deleted files are
out; a rename uses its new name). Exclusions use closed facts only: a file in
`lspSpawnHeavyInclude`, `integrationInclude` or `realHarnessInclude` (the three
arrays live in `scripts/lib/vitest-lane-lists.mjs`, imported by
`vitest.config.ts` and the enumeration script), under `tests/real-harness/`, or
ending `.integration.test.ts` is left out. Source text never decides: a
POSIX-only or macOS-only file runs and its own Windows gate skips it. An
unreadable or empty lane list fails the step. Excluded files and the reason for
each are listed in the job summary. The diff is computed with `git merge-base`
and `git diff --name-status -M -z` between the pull request head and the merge
base; a missing base or failed diff fails the enumeration step, which never
falls back to the plain subset.

At most 12 added or changed files are added to the subset (`WINDOWS_PR_EXTRA_FILE_CAP`).
The last ten job durations read on 2026-12-26 with `gh run list --workflow ci.yml`
and `gh api repos/apmantza/pi-lens/actions/jobs/<id>` ranged from 212 s to
320 s against the 13-minute job timeout. Job 160792928422 ran its 60-file
Windows test step in 241 s, so 12 extra files at that observed average add
about 48 s and leave about 412 s of the 460 s headroom
(`tests/fixtures/windows-pr-cap-measurements.json`). The cap is a file-count
bound from these durations, not a worst-case wall-time proof. Over the cap, new
files are selected first, then changed files; the rest are listed in the job
summary as not run. An extra file that ran 0 tests (all skipped) is also named
in the summary, so it reads as unexecuted rather than covered.

Pull request failures are compared with the weekly Windows known-red baseline
(`tests/support/windows-nightly-known-red.json`) through the nightly's own
comparison (`scripts/lib/nightly-known-red.mjs`). A baselined failure is excused
only when its file is in the selection metadata's `selected` list and not in the
plain subset; a failure in a plain-subset file always fails, baselined or not.
Missing or unreadable selection metadata excuses nothing and fails the run. A
new failure, timeout or incomplete run fails the job, and baseline rows for
files not run are ignored. Push, schedule and merge runs keep the plain subset
and fail on any failing test as before. On a pull request the `windows-vitest`
execution floor counts passed plus failed tests for `metadata.subset` files
from the JSON report and selection metadata (through
`check-skip-census.mjs --executed-count`), so extra PR files cannot hide a
plain-subset shortfall; missing, unreadable or empty metadata or report refuses
rather than producing a number. Push, schedule and merge runs keep the log
count command. On a pull request the `Skip census` step also passes the
selection metadata so the `win32` census judges only files in `metadata.subset`;
a missing or unreadable metadata file fails, colliding skip identities are
checked only in scope, structural report checks stay whole-report, and a scope
with no assertions refuses while an all-skipped in-scope file is valid
evidence. Skips in extra PR files are not census-gated and are listed in the
job summary. Push, schedule and merge runs keep the plain census command over
the whole report.

## The weekly Windows full suite

`unit-windows-nightly.yml` (the file and workflow id keep their old name) runs
the Vitest suite on `windows-latest` once a week, Saturday 01:45 UTC, and on
dispatch. It is advisory: no pull request carries a row for it. A failure the
known-red baseline (`tests/support/windows-nightly-known-red.json`) does not
name, or a baselined test that now passes, files or refreshes one tracking
issue (`weekly: Windows full suite differs from its known-red baseline`, label
`nightly-drift`) when the run is scheduled or on `master`; a dispatch from
another branch runs the comparison and leaves the tracker alone.

It leaves out the test files the `Unit tests Windows` leg already runs
(`scripts/lib/win32-gate-population.mjs`, `--files`), computed from the
checkout at run time (`scripts/windows-weekly-population.mjs`) so the two
cannot drift: a file that leaves that leg rejoins the weekly run on the next
one. Every other test file runs: a classifier that also left out the files it
proved platform-free was tried and removed, because source-text rules cannot
close every spelling of a host access and the skip saved under 0.1% of worker
time.

Each shard records its own `skip-files.txt` and `population.json` beside its
results. The comparison counts the distinct test files observed across all
shards and holds that count to exactly the population's `runFiles`, so a run
that lost files, or ran files the skip list should have left out, or whose
shards disagree on the population, reads as incomplete. It checks the union,
not each shard's slice: a shard that ran another shard's files too is not
caught.

## Smoke paths and shard weights

The same script's `smoke` output (`PR_SMOKE_PATHS`: RPC, install, LSP launch,
trust) makes `install-smoke.yml` run all four pi-load cells on a pull request;
any other PR that reaches that workflow keeps the one pnpm-global cell
(`tests/config/pr-smoke-paths.test.ts`). Its advisory LSP handshake job runs on
a dispatch only; the tool-smoke nightly runs the same command (#5182).
`strict-install.yml` runs the install drift check nightly and on dispatch.
Only a scheduled run or a dispatch on `master` updates the tracking issue.
The Unit shards are packed by the per-file seconds in
`scripts/test-shard-weights.json`; regenerate it when
`tests/config/test-shard-assignment.test.ts` reds, or when new tests leave
files unknown, with `node scripts/gen-test-shard-weights.mjs` from either the
shards' uploaded `vitest-results.json` (`--run <dir>`) or the nightly journal
(`--journal <file> [--days 5]`, no GitHub API: `git fetch <remote>
data/test-history`, then `git show FETCH_HEAD:history/test-daily.ndjson`).
A file the snapshot does not know costs the median of its own Vitest project.
Files that mostly wait run three at a time in the `waiting` project; the rule for
adding one is at `waitingInclude` in `vitest.config.ts`. A file runs alone, in
`wall-clock-budget`, for one of four reasons: a real clock decides its verdict, its
children fill the runner, it changes files that other tests load, or repeat runs
beside other files took a case past its limit. A slow test or a real child alone is
no reason; that file goes to `default`, or to `lsp-spawn-heavy` with a language
server. The roster and each reason are in `wallClockBudgetInclude` in
`vitest.config.ts`, and `tests/config/timing-sensitive-coverage.test.ts` checks them.
Since #3801, `lsp-spawn-heavy` (three files at once) and `real-harness` (two) run
several files at a time; the other lanes did not change. `grammar-heavy` and
`tmp-fixture-hygiene` also have one worker, next to `wall-clock-budget`.
Prefer `--run` over the journal, on the newest 10 or more green master pushes.
A push that relied on a pull request run has no shard artifacts: download those of
the run it names.
The journal's five-day median held a regressed file (`tool-state-matrix`, 302 s
against 60 s once fixed) for days after its fix. The shard count
and the figures behind it are in the comment above the `test` job in `ci.yml`.

## Actions cache

Actions cache. The repository cache is capped at 10 GB. The nightly
smoke workflows restore the managed tool tree through
`.github/actions/tool-tree-cache`, keyed on the hash of
`clients/installer/index.ts` (every pin) plus the ISO week; a pin that moves out
of that file moves the action's `hashFiles` target in the same change
(`tests/config/tool-tree-cache-workflow.test.ts`). A smoke saves its tree once
its last install step ran, red or green, because the key is first-wins per week.
`cache-prune.yml` runs `scripts/prune-actions-cache.mjs` nightly and when the
`CodeQL` workflow completes on master (its overlay base database is ~785 MB per
run, and the nightly run starts hours late), so a closed pull request's
caches and superseded copies never fill the cap; only its `prune` job holds
`actions: write` and passes `--apply`. `cache-prune-plan.yml` runs the read-only
preview on pull requests that change either workflow or the script
(`tests/config/cache-prune-workflow.test.ts`).
A workflow that `pull_request_target` or `workflow_run` starts never restores
or saves a cache, so a pull request cannot poison what a privileged run
restores (`tests/config/untrusted-trigger-cache.test.ts`).

## Run the LSP nightly locally

`node scripts/local-nightly.mjs <server>` runs the rows of `tool-smoke.yml` for
one server in a container. `docs/local-nightly.md` has the options and the costs.

## Workflow jobs no pull request runs

A workflow job no pull request can run needs a registered reason in
`tests/config/workflow-pull-request-reachability.test.ts`, and the branch run
(`gh workflow run <file> --ref <branch>`) quoted with its run id (#3043). The
same quote is enforced per file for an edit to any workflow whose post-image no
`pull_request` run executes (no trigger, `pull_request_target` only, or a
filter that excludes the file): `scripts/check-pr-body.mjs` reds the body
without it. `Workflow run unaffected: <file> — <reason>` clears the rule only
for a workflow with no `workflow_dispatch` trigger or an edit of comments and
blank lines, verified against the merge base (#3085). The run id is quoted
evidence, not verified provenance.

## Heavy-advisory census pins

For `tests/config/heavy-advisory-gate-workflow.test.ts`, set
`PI_LENS_PRINT_PINS=1` to print the current parsed census pins as pasteable
assertion lines after workflow edits; the assertions remain shrink-only pins.

## Pre-push and the stale-build guard

The stale-build guard rejects a missing or older compiled twin. Pre-push and
`lane:check` also rebuild the bounded `dist/` dependency population before
governance suites when a bundled file is missing or older than its source.
Pre-push diffs each pushed ref against `origin/master`, or `upstream/master`
when that has commits `origin/master` lacks, and
skips a head whose tree-bound record already passed the same selection. When
that base range cannot be resolved it falls back to the remote-tip
range, and to the loud build-only pass only when that cannot resolve either.
Pre-push fails
when its bounded test-lock wait times out (#3717); `PI_LENS_PREPUSH_LOCK_SKIP=1`
is the only lock opt-out and is logged to `pre-push.log`. CI stays the gate.
