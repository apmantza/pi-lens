<important if="touching git guard and host adapters rules">

### Git guard and host adapters

- Git command classification has one lexer and one guarded-verb matcher seam.
  Unknown wrappers and indirect guarded verbs fail closed. Text-consumer
  allowances recurse through command substitutions and execution contexts. A
  substitution's output is read both empty and opaque (shape 61).
- The commit gate reads two states: the inline-blocker records
  (`BlockerLedger`, `runtime.blockers`), then the persisted `turn-end-findings` record. A
  collect-later runner's blocking findings join the map through
  `clients/deferred-runner-blockers.ts`, never a second store: the turn-end
  late-runner lane records them before the blocker replay (so the replay is
  their one delivery and the composer persists them), and the gate judges
  answers that settled but no turn end has drained, then refreshes the
  persisted record (`syncGitGuardRecord`) as the inline path does at
  `tool_result`. Both sites call one verdict, `judgeDeferredRunnerFindings`
  (freshness, then policy), and the record's `sources` and `lines` come from
  `clients/inline-blocker-fields.ts`, shared with the pipeline's writer. A run
  still in flight does not gate, and an edit to the file while its re-check is in
  flight clears the record until that answer settles (#3814). The gate and the
  record's writers in `clients/git-guard.ts` and the turn-end composer read it
  at any age. Each blocker section keeps the session that wrote it (top-level
  `sessionId`, other owners in `carriedBlockers`; a record without that field
  is one owner's), and a writer replaces only its own session's sections.
  Another session's section leaves only for a file a dispatch checked
  whole and found clean (`checkedWholeFile`), or whose file is gone. Its text
  no file owns (a project lane's report: CVEs, secrets, cascade) leaves only
  when its owner rewrites it, or at a turn end once `DEFAULT_MAX_AGE_MS` has
  passed since its owner's own write (`blockerWrittenAt`, per partition; the
  record's own timestamp moves with every writer). A record written before
  this version has no stamp: the first turn end of another session that
  carries it (a composer write or a settled turn end) writes one, and its
  window starts there. Only a write logs what it drops. The gate judges
  another session's section by its file (#5968, below). A settled turn end
  drops this session's sections and another session's expired text no file
  owns, and retires a record that is this session's own, claims no blocker, or
  holds no structured claim (the `--lens-guard`-off writer's), with one
  `record_retired` row (#4725). A dispatch that never answered
  (`pipeline_crash`, `pipeline_error`) is latched per file, apart from the
  record's latch, and only that file's own returning dispatch clears it.
- Inline blockers have owners (#4921). A blocker belongs to the turn session
  whose write recorded it; a record with no `session` is the coordinator's.
  The commit gate reads every record, whoever owns it, because the tree is
  shared. A turn end reads only its own session's records: it delivers,
  sweeps, re-judges and consumes those, and files its guard section under its
  own id. The gate's missing-file sweep (#5020) retires only its own
  session's rows, because it persists into the cache of the acting session's
  own records, whose cache is the coordinator root's cache or the session
  cwd's, whichever wrote them, so another session's dead-cite row waits for
  that session's own gate or turn end. A write that takes nothing out of
  another session's record leaves that record alone and latches nothing.
- A recorded blocker belongs to its file, and an outside fix lets go of it the
  same way for every session (#5968). `retireInlineBlockersChangedOnDisk` is
  the one transition; at the gate it judges every session's live records and
  the stored sections of other sessions (`adoptStoredBlockers`, set aside again
  when the gate has answered). `session_mismatch` is left for what no file
  answers for: text no file owns, another session's failing test run, a section
  the gate could not read into the ledger, and a section about the same bytes as
  a live row the user's marks suppressed, until the file is written again. What the next commit gets,
  whichever session recorded the blocker (live, ended, resumed, forked, or only
  in the stored record) is below. Two sessions can hold blockers in one file
  about different bytes, so each stored section carries its owner's own hash
  (`BlockerPartition.contentHashes`) and answers by that alone:

  | The file | The commit |
  | --- | --- |
  | holds the recorded bytes, or bytes a pi-lens check read and did not find clean | refused every time; a peer's blocker names the file and "another session" |
  | holds other bytes, written outside pi-lens | refused once; the next one runs, its result names up to three such files and counts the rest, and the stored section goes |
  | changed outside again after that refusal | refused once more |
  | holds the recorded bytes again after the release | refused every time again, while this process lives |
  | was checked whole and found clean | runs |
  | was deleted | runs |
  | disappeared, and git has no answer or names unchecked new files | refused once |
  | imports a file that was deleted (#6541) | refused once naming the import, then runs (no unchecked-commit notice or revert-hold) |
  | cannot be read, or the record has no hash for it | refused every time: unknown is not changed |

  The release speaks for the file on disk. The staged check still judges the
  staged bytes. A section's stored hash is the one its blocker was found in, so
  a write about another file never samples it again (`writeGitGuardRecord`).
- A missing file never ends its blocker record (#6746); it only decides what the
  gate says, held in the record's `fileGone`. A read of the ledger leaves the
  record out. The next `tool_call` asks git where the file went
  (`publishGoneBlockedFiles`) and publishes the answer as a disk change, whose
  `moved-records` subscriber carries the record to the new path. A plain
  deletion holds no commit (#5950 B1). Unchecked new files, or no answer from
  git, make the gate refuse once. The first read that finds the file back clears
  both the absence and that refusal, so the record blocks again. A process
  whose ledger never held a stored section adopts it once, under the section's
  session, for the same question (`adoptStoredBlockers`).
- A write by pi-lens itself ends no blocker (#5998): no check ran, so nothing
  was proven fixed. The gate and the session read retire a record whose file
  changed on disk (#5932); the gate first refuses once and names the re-check
  (D1 of #5999), and a look that still finds the blocker re-arms the record at
  the bytes it read instead (#5998). So a pi-lens writer whose file no
  dispatch checks afterwards takes `holdBlockersOverOwnWrite`
  (`clients/own-write-blockers.ts`) right before its first byte and settles it once the writer has ended, late
  children included. While a writer runs, its file's record stays. At the
  settle the record moves to the new bytes only when the bytes before the write
  were the recorded ones; an outside edit keeps its own rule.
- The commit gate is keyed by the repository being committed (#4941), not by
  session. A commit/push is judged by the unresolved blockers whose files lie
  in the git checkout it targets (`resolveGitCheckout`, the seam the review
  graph and the analysis root use) or in a checkout nested inside it, whoever
  wrote them; a linked worktree of the committed repository is a checkout of
  its own, never the parent's. This covers every reader the gate has: the
  inline-blocker latch memo, the stale-suppression scan, the dispatches that
  never answered, and the record-failure latch, which holds one reason per
  project (a failure or a write about repository B never replaces or clears
  repository A's). A sub-agent committing in repository B is not refused for a
  blocker in repository A; one committing where the blocker is still is. The
  target comes from `resolveCommitScope` and fails closed: only plain `git`
  segments (spelled `git` or a system path such as `/usr/bin/git`; global
  option `-C <existing, unexpanded directory>` only) beside a short list of
  neutral commands (`echo`, `tail`, ...) are placed in a tree, and only in a
  process whose environment sets none of `GIT_DIR`, `GIT_WORK_TREE`,
  `GIT_COMMON_DIR`. The gate never resolves PATH, so a bare `git` is trusted
  whatever executable the shell finds under that name. `cd`, an assignment,
  `--git-dir`, `--work-tree`, `-c`, a wrapper or any other path named `git`, a
  `~` operand, a substitution that runs git, any other command in the chain,
  or a directory outside a checkout leaves the command unscoped, and an unscoped command, a verdict that names no
  file, and a caller that passes no command are judged by every blocker. The
  persisted `turn-end-findings` record stays the committing session's
  project's (`cwd`): for `git -C <other repo> commit` it is not read for the
  targeted repository, so that record's blocker can be missed (a gap that
  predates #4941).
- A staged file its linter did not check does not commit silently (#6759).
  `unansweredAtCommit` (`clients/dispatch/types.ts`) admits a closed list of
  skip reasons that hold nothing; every other stated reason, one added later
  included, refuses once per session for the same file, bytes, linter and
  reason, and the next commit passes with one `staged-delta-gap-accepted`
  record. A run that failed, and a skip that states no reason (what a linter
  that broke returns), refuse every time. A
  linter that timed out refuses for the timeout, and the pause it starts does
  not refuse those bytes again.
- The shared-checkout guard refuses unsafe worktree mutation when another live
  session and uncommitted work are both proven. It never auto-stashes.
- `mcp/server.ts` talks to the engine through `clients/lens-engine.ts` and
  imports its own host modules from `clients/mcp/` directly. A mirrored
  capability is one engine method plus one route. MCP transport remains
  hand-rolled and dependency-free.
- Host SDK imports are type-only, except one lazy import in `index.ts` (#3506),
  which `tests/host-sdk-type-only.test.ts` admits by count.
  `clients/file-mutation-queue.ts` uses it to look up pi's
  `withFileMutationQueue`, and records a failed lookup or a second SDK copy.
  Runtime dependencies belong in `dependencies`.

</important>
