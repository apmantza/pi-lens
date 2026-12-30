# Read-guard model

A TLA+ model of the read-before-edit guard (`clients/read-guard.ts` `checkEdit`) for one
file. It covers the agent's reads and edits, pi-lens' own writes (the
immediate autofix, the deferred `agent_end` format), another writer, and
session boundaries. The `TLA+ models` CI job
(`node scripts/check-tla-models.mjs`) checks every config here against its
`\* expect:` line.

Issues: #3519, #3520, #3521, #3522, #3523, #3524 and #3525 are fixed in the
code and modelled as such; so are #4131 and #3603 (#4187: authorship follows
content identity and the branch). The one config that still turns the #3520 mtime
fallback on (`TreeDrainFencedMtime`) is a mutant of the fix (`violated`).

## Scope

The model covers **positional** edits: `oldRange`, `edits[].range`, and the
hashline adapters. The guard fully enforces only this class. An `oldText` edit
is content-validated by the host, so `checkEdit` gets `skipSnapshotCheck` and
`oldTextResolved` (`clients/runtime-tool-call.ts` `handleToolCall`). For such an edit, FileTime and
the snapshot are skipped and out-of-range is only a warning. The only checks
left are zero-read and the bridge content binding. Since #4185 round 2 the
model has that edit too, as `"oedit"` (`VerdictOldText`): the zero-read gate
alone, the host applying only a text that matches the disk, no own-edit record.
It exists to witness what a read record that delivered nothing can license
(`FailedRead*`); FileTime and the snapshot stay out of scope for it.

A file is a sequence of line tokens. Every write mints fresh tokens, so token
equality is `lineContentHash` equality. A whitespace-only rewrite counts as no
change.

## Actors

- **The agent**, one tool at a time (pi awaits each handler):
  - **read** (full or ranged): the tool_call provisional record, which takes
    a FileTime stamp (`clients/runtime-tool-call.ts` `handleToolCall`), the host read, then the
    tool_result record that supersedes it (`clients/runtime-tool-result.ts` `handleToolResult`).
    Since #3524, when the file moved after the tool_call's stamp, that record
    is hashed and sized from the delivered text and keeps the stamp. The two
    records carry two identities (#4138, #3831, #4185 round 2): the provisional
    record's `source` is the call's own id, which the delivered record's
    `supersedes` uses; the delivered record's `toolCallId` is the transcript
    identity (the parent codemode call's id for a nested read), which the
    branch filter reads. A provisional record has no `toolCallId`
    (`ProvisionalCredit = FALSE`);
  - **failed read** (`"fread"`, #4185 round 2): the tool_call capture, then a
    host error (offset past EOF), then a tool_result that delivers nothing;
    the call's end drops the capture (`RevokeFailedRead`; at the tool_result
    in rounds 2 and 3, at `tool_execution_end` through
    `ReadGuard.dropProvisionalReadByCall` since round 4). Before it the
    capture stayed, with no `toolCallId`;
  - **blocked read** (`"bread"`, #4185 rounds 3 and 4): the tool_call capture,
    then an extension loaded after pi-lens blocks the call. pi emits no
    tool_result, only `tool_execution_end`, before the run's next tool_call.
    Two steps (`BlockedReadCall`, `BlockedReadEnd`), because the capture lives
    from the block to the action that releases it (`BlockRelease`): the run
    boundary (`Turn`, `"run"`, round 3) or the call's `tool_execution_end`
    (`"end"`, round 4, which keeps the run-boundary drop as a backstop);
  - **id-less read** (`"iread"`, #4387 round 2): a whole-file read that
    another extension's tool showed the agent and a read bridge recorded with
    no `toolCallId` (`IdlessRead`). It stamps FileTime (#3865), and every move
    drops it;
  - **positional edit** of 1 or 2 lines: `checkEdit` at tool_call,
    optional relocation, the host apply, then `recordWritten` at
    tool_result. Since #3523, an edit the guard allowed unrelocated
    (`markToolCallEditInPlace`) is recorded as a read of the lines it
    wrote, hashed from its `newText` (`clients/runtime-tool-result.ts`
    `handleToolResult`). Only a
    single `edits[].range` replacement is recorded (#3760): a multi-range
    batch, an `oldRange` edit and a hashline edit keep being refused on a
    re-edit, and a relocated edit is never recorded (`OwnEditRelocInsert`);
  - **write**: `noteCreatedFile` at tool_call, the host write, and
    `recordWritten`, which injects the creation read (`read-guard.ts`
    `injectCreationRead`). Since #3524's remainder it is hashed from the
    write's executed `content`, not from disk. The turn's first write then
    runs the immediate autofix (`clients/pipeline.ts` `runAutofix`), calls `recordWritten` again
    (`clients/runtime-tool-result.ts` `handleToolResult`), and shows the agent
    what the fix changed in the text it sent (#6599; the whole file before
    that). With its own text the agent then holds the post-fix bytes: the
    "attachment" of this model. Since #3519 the attachment, when delivered, is
    recorded as a whole-file read hashed from the post-fix bytes.
  - **bash** (a recognized bash write, `BashWrite`): `recordWritten` with
    `stampFileTime: false` (#3525) and no creation read
    (`clients/runtime-tool-result.ts` `handleToolResult`). The command is in the
    conversation, so the agent knows what it wrote; the file gets authorship and
    no read record. The format drain also sets `written` with no read, but the
    agent never saw its bytes; `BashWrite` is the one action that authors with
    no read and with the agent knowing the bytes, so it is the witness that the
    zero-read arm of `checkEdit` lets an own write through (`BashAuthored`,
    #3520).
  - **owned in-process write** (`"own"`, #4187 R4-1): a pi-lens tool that
    writes bytes of its own through an in-process producer
    (`ast_grep_replace` with `apply: true`, an `lsp_navigation` rename,
    `lens_diagnostic_mark`'s suppress). Two steps, `OwnCall` then `OwnWrite`,
    because the license is checked at the call and spent at the write. At
    `tool_call` the writer retires a broken authorship for the paths it named
    and records exactly those as checked (`clients/read-guard.ts`
    `noteCheckedPaths`; the sites are the observational net's arm in
    `clients/runtime-tool-call.ts` for a call that names one path, and
    `retireAstGrepApplyTargets` for an apply's `paths` array); its
    `recordWritten(advanceAuthorship: true, toolCallId)` then advances only a
    path that call licensed (`mayAdvanceAuthorship`). A tool writes a wider
    set than it names (a rename's importers, an ast-grep folder or its project
    default), and every path outside the licensed set ends its authorship
    instead. The `(call,path)` license is consumed by the first `OwnWrite`; a
    second record under the settled call id is `OwnWriteAgain` and cannot
    re-baseline. `OwnWriteUnchecked` (`"ownwrite"`) is the round-4 mutant: the same
    write with no call, advancing every path it changed. `External` may land
    between the two steps, which is the tool-run window in Limits (R4-6).
- **Another writer** (an external editor, a second pi-lens instance, git):
  changes the file between any two steps. With `ExtPhases` it can land inside
  a tool call.
- **The deferred `agent_end` format drain**: rewrites the file, then calls
  `recordWritten` (`clients/runtime-agent-end.ts` `handleAgentEnd`). Since #3525 that call credits
  authorship (`written`) and leaves FileTime where it was
  (`stampFileTime: false`): the agent never saw those bytes. The format
  service's own FileTime is its own table (`format-service.ts`, keyed
  `<session>:format`) since #3785 review round 2. Before that it was built
  with the guard's session id, and a `FileTime` is keyed by session id, so
  its stamp before formatting (`pipeline.ts` `runFormatPhase`) and after
  (`FormatService.formatFile`) landed in the guard's table: production
  was `FormatStamp = TRUE` (`UnhashedFormatStampOn`) even with
  `stampFileTime: false`. With `DrainMode = "atomic"` it
  runs inside the turn boundary. Otherwise it is queued at `Settle` (pi's
  `agent_settled`, when pi already accepts `/tree`) and lands in `Drain`,
  possibly after a `/tree`, or an aborted or failed drain puts it back
  (`Requeue`) for the next settle. `"unfenced"` credits its
  `recordWritten`. `"settle"` (#3521 round 2) refuses it once a `/tree`
  moved the branch since the settle that dequeued it, so requeued work is
  credited to the new branch. `"fenced"` (the code since #3521 round 3)
  refuses it against the epoch the work was queued with, which `Requeue`
  keeps; a new write on the current branch merges into the newer epoch.
- **Boundaries**:
  - user turn;
  - `/new` (a fresh guard);
  - `/fork` (a fresh guard in a new activation; pi forks *before* a chosen
    user message, so the conversation loses everything after it);
  - `/tree` (the conversation moves inside the same activation).

  Since #3521 (`BranchFilter`), both keep exactly the records whose tool
  result is on the new branch, each whole, and clear the FileTime stamp,
  `writtenThisSession`, pending creations and the edit history
  (`read-guard.ts` `retainBranch` /
  `importBranch`, `index.ts` `session_tree` and `session_start`). Before it,
  `/fork` imported nothing (pi re-runs the extension factory, so the
  closure-local stash died) and `/tree` had no handler.

`know` is what the conversation has shown the agent: read results, its own
edits and writes, and the authoritative attachment.

## Switches

The current code is `HandlerEvidence = FALSE`, `CreationHandlerEvidence =
FALSE`, `RecordAuthoritative = TRUE`, `RecordOwnEdit = TRUE`,
`OwnEditSkipsReloc = TRUE`, `MtimeAuthored = FALSE` (since #3520; `TRUE`
before it), `OwnEditRescue = FALSE`,
`BranchFilter = TRUE`, `FormatStamp = FALSE`, `SpanSnapshot = TRUE`,
`RelocFromLatest = TRUE`, `WholeVouchesPastEnd = FALSE`, `ForkAtBoundary = FALSE`,
`DrainMode = "fenced"` (every config before #3521 round 2 keeps `"atomic"`,
its old shape), `AuthorIdentity = TRUE`, `RetireAtWrite = TRUE` and
`AuthorBranch = TRUE` (all three since #4187; `FALSE` is the code before it),
`BridgeNoAdvance = TRUE` (since #4187 round 3; `FALSE` on its round-2 head),
`ProvisionalCredit = FALSE` (`TRUE` only on #4185's round-1
head, which stamped the transcript identity on the provisional record) and
`RevokeFailedRead = TRUE` (since #4185 round 2; `FALSE` before) and
`BlockRelease = "end"` (since #4185 round 4; `"run"` on its round-3 head,
`"none"` before, which the two configs of older heads keep). The run-boundary
drop `BlockRelease` adds to `Turn` changes no other config's count: with
`RevokeFailedRead = TRUE` no capture is left at an idle step. `ForkImport` is read only when `BranchFilter = FALSE`; the code before #3521
was `ForkImport = FALSE` (the fork imported nothing), not `TRUE` as this file
used to say. `SuppressByNewerContext` (`TRUE` before #3522) is read only when
`SpanSnapshot = FALSE`, so every config sets `SpanSnapshot = TRUE` and its value
is inert. `WholeVouchesPastEnd` (#3522 part 3, a whole-file view also vouching
that lines past its end do not exist) is not in the code, and no invariant
needs it.
A config that turns one of these off either names the bug it isolates (for
example `MtimeAuthored = FALSE` in `Guarded`, so bug 2 does not mask the rest,
before #3520 fixed it)
or is a mutant of a fix (`*NoRecord`, `EvidenceAtResultHandler`,
`OwnEditRelocInsertRecorded`, `SpanSnapshotFixAnyReloc`, `SpanSnapshotFixNoOwnRecord`,
`TreeDrainFencedMtime`, which sets `MtimeAuthored = TRUE`).

Every switch above, and every `ReadGuard.tla` switch a config overrides with
`<-` (`ZeroReadInjects`, `OldTextRetires`, `InjectNamesAuthorship`,
`OldTextNeedsNamedRead`, `PipelineCreditsOldText`, `KeepEmptyScope`), is
pinned in `formal/switch-pins.json` to a test that drives the real code
(#4393). `tests/config/tla-switch-pins.test.ts` fails when an `expect: pass`
config disagrees with a pinned value; `DrainMode = "atomic"` is admitted there
as a narrowing of `"fenced"`. A change to a pinned behaviour flips the switch,
its configs, the registry value and the pin test together.

## Guard (as coded)

The model follows `checkEdit` step by step:

- **Zero-read.** The authorship check: `writtenThisSession` only, since
  #3520. Before it, also `mtime >= sessionStartMs` (`MtimeAuthored = TRUE`).
  Since #4187 the record (`written`) holds the bytes it was credited over
  (`written.c`), and the check also asks that the disk still holds them
  (`AuthorIdentity`; the code's `stat` pre-filter is not modelled, since a
  token is content). A write that carries no bytes of its own (the bash
  write's tool_call, an owned in-process writer's tool_call, the drain's
  start) first retires a record whose bytes changed, and no later write
  resumes it (`RetireAtWrite`,
  `retireChangedAuthorship`). `/tree` and `/fork` keep a record iff the write
  that named it is on the kept branch (`AuthorBranch`, `KeptAuth`); a
  pi-lens writer (the drain, `WriteRW2`) names none and keeps the record's
  (`Carry`). `pbash` is a recognized bash write of one line, the F6 shape.
  `bridge` is a mutation-bridge write of one line with no pre-write check of
  its own: a co-process producer's `recordMutation` after the fact, a
  server-initiated `workspace/applyEdit`, the settled sweep's replay, or a
  drain record that reaches the guard unlicensed. It may create a first
  record and otherwise ends an existing one whose bytes it changed instead of
  advancing it (`BridgeNoAdvance`, `advanceAuthorship: false`). `own` is the
  owned in-process write (Actors above): its call retires first, as bash does,
  and licenses an advance for exactly the paths it checked (`noteCheckedPaths`),
  which the write then spends (`mayAdvanceAuthorship`); `ownwrite` is the same
  write with no call, the round-4 mutant (R4-1) that advanced every path it
  changed. The observed replay, the one mutation-bridge producer with a
  tool_call of its own, is the `own` shape since #4187 round 5.
- **FileTime.** Whole-file mtime/ctime/size. The rescue is
  `canIgnoreStalenessByHashes` (`canTreatStalenessAsOwnPriorEdit` is gone
  since #3525).
- **Coverage.** `checkCoverage`: the union of non-provisional ranges, widened
  by `contextLines`.
- **Snapshot.** `validateRangeSnapshot`: each line of the range against the
  newest non-provisional read that delivered it (`newestViewOfLine`, the
  effective range, never the `contextLines` zone). Since #3522, before it a
  context-widened candidate that covered the whole range, and the "a newer
  unavailable candidate cancels the mismatch" rule. The model treats a read
  without hashes as delivering nothing, and the code as delivering a line it
  cannot check; the two agree because `Hashes` is global here.
- **FileTime rescue.** `canIgnoreStalenessByHashes` asks the same per-line
  question (`HashRescue`).
- **Relocation.** `findRelocation`: only from the read that is the newest view
  of every line of the range (`RelocFromLatest`), which must match uniquely.

## Invariants

| Invariant | Promise |
|---|---|
| `NoStaleAllow` | An allowed or relocated edit of lines the agent was shown lands on lines that still hold what it was shown. `read-guard.ts` header items 2-3; `importBranch` never re-hashes a record from today's disk. |
| `NoBlindAllow` | An edit of lines this conversation never showed the agent is refused. Header item 1, "Read state from session 1 never authorises session 2". With `contextLines > 0` the guard admits ±contextLines by design (`ContextSlack`). |
| `NoFalseBlock` | With hashes, an edit whose target lines hold exactly what the agent was shown is never refused. The attachment tells the agent what the file holds now. `recordWritten` exists so an own write "doesn't trigger file_modified". |
| `NoIdlessAuthoredRead` | The read the zero-read arm injects over an authorship that names a call names a call too (#4387 round 2, review F2), so no move keeps the authorship and drops the read that bounds it. It is a witness for the `InjectNamesAuthorship` switch: with the switch on it holds by construction, and `AuthorInjectIdlessPre4387R2` shows it fail with the switch off. |

`NoStaleAllow` and `NoFalseBlock` are the two directions of catalog shape 54:
a record built from the conversation's bytes must neither pass a stale edit
nor refuse an exact one.


## Results

TLC 2.19 (`tla2tools.jar` v1.7.4), `-workers auto`. Times were measured on a
loaded machine (load average about 6-8 on 4 cores): 80 s for the 30 configs
before #3521 (82 s wall at `-workers 2`), `NewSession` the slowest at 14 s.
With #3521's eight configs and the deterministic `-workers 1` (#3517), the
36 configs took 164 s one after another at load average about 4-6; the
#3521 configs were 56 s of that, `TreeFilterExt` the slowest at 21 s. The
three drain configs of #3521 round 2 took 13 s, 4 s and 4 s at load average
about 45.
The distinct-state counts below were measured again at `-workers 1` on
#4387 round 3's head. A violated row's count depends on the order TLC
explores the states in.

`Guarded` runs at three agent ops to fit CI's `TLA+ models` budget (#3572).
At three ops, every mutant keeps its verdict and the #3523 flip still flips.
The four-op interleaving (for example two reads and two edits) was checked
only once, at the old bound: it passed with 969,664 distinct states on the
head that added this model. It is not checked in CI.

| Config | Models | Expect | Distinct states |
|---|---|---|---|
| `AutofixFalseBlock` | #3519 fixed: a one-line edit of the attached content | pass | 19 |
| `AutofixFalseBlockNoRecord` | the same without the attachment record (the code before #3519) | violated `NoFalseBlock` | 12 |
| `AutofixRelocate` | #3519 fixed: a two-line edit of the attached content | pass | 17 |
| `AutofixRelocateNoRecord` | the same without the attachment record | violated `NoStaleAllow` | 13 |
| `AutofixRecorded` | #3519 fixed, another writer anywhere, 1- and 2-line edits | pass | 254 |
| `AutofixRecordedNoRecord` | the same without the attachment record | violated `NoFalseBlock` | 76 |
| `AutofixPastEnd` | an older creation read still covers a line past the attachment's end: the per-line rule refuses it (#3522 part 3 needs no code) | pass | 23 |
| `OwnReEdit` | #3523 fixed: the agent re-edits a line it just wrote | pass | 2,036 |
| `OwnReEditNoRecord` | the same without the own-edit record (the code before #3523) | violated `NoFalseBlock` | 268 |
| `OwnEditReloc` | #3523 fixed: a relocated edit is not recorded; write + autofix, an other-writer insert, a relocated edit, then an edit | pass | 1,619 |
| `OwnEditRelocInsert` | #3760: ranged reads, another writer's insert, an own edit, a relocated two-line edit, then an edit at the agent's numbering; the relocated edit is not recorded | pass | 609,580 |
| `OwnEditRelocInsertRecorded` | the same with the relocated edit recorded at the lines it wrote: the next edit passes on the wrong line of the agent's own text | violated `NoStaleAllow` | 39,157 |
| `EvidenceAtResult` | #3524 fixed: another writer lands between the host read and the tool_result | pass | 23,571 |
| `EvidenceAtResultHandler` | the same with the read taken from disk at tool_result (the code before #3524) | violated `NoStaleAllow` | 352 |
| `EvidenceFromDelivered` | #3524 fixed, another writer anywhere, replace/delete/insert | pass | 96,907 |
| `CreationAtResult` | #3524 remainder fixed: the injected creation read is hashed from the write's content | pass | 1,619 |
| `CreationAtResultHandler` | the same hashed from disk at tool_result (the code before it) | violated `NoStaleAllow` | 923 |
| `Guarded` | current code, reads, one-line edits, another writer between tool calls, three agent ops (#3572) | pass (all three invariants) | 69,531 |
| `GuardedNoCoverage` / `GuardedNoSnapshot` | `Guarded` without `checkCoverage` / `validateRangeSnapshot` | violated `NoBlindAllow` / `NoStaleAllow` | 316 / 6,757 |
| `NewSession` | current code across `/new` | pass | 316,790 |
| `Unhashed` / `UnhashedNoFileTime` | current code without line hashes / without FileTime | pass / violated `NoStaleAllow` | 13,925 / 155 |
| `ContextSlack` | the admitted `contextLines` slack | violated `NoBlindAllow` | 47 |
| `MtimeAuthored`, `MtimeAuthoredNew` | #3520 fixed: another writer's mtime authors nothing, alone and across `/new` (`MtimeAuthored = TRUE`, the code before it, violated `NoBlindAllow` at 9 / 36 distinct states) | pass | 8 / 378 |
| `BashAuthored` | #3520 no-drop witness: a recognized bash write authors a never-read file, no other writer, then an edit; three agent ops. With the zero-read check ignoring `written` it violates `NoFalseBlock` (6 distinct states). A fourth op (bash, edit, bash, edit) blocks with `file_modified`, since a bash write leaves FileTime stale by design (#3525), so the bound stays at three | pass | 57 |
| `TreeFilter` | #3521 fixed: `/tree` with reads, ranged reads, edits and writes | pass | 50,434 |
| `TreeFilterExt` | #3521 fixed, another writer anywhere | pass | 344,794 |
| `TreeFilterUnhashed` | #3521 fixed without hashes | pass | 1,174 |
| `TreeCarriesReads` | the same as `TreeFilter`'s base with `BranchFilter = FALSE` (the code before #3521: no handler) | violated `NoBlindAllow` | 337 |
| `ForkFilter` | #3521 fixed: `/fork` | pass | 50,057 |
| `ForkFilterUnhashed` | #3521 fixed at `/fork` without hashes | pass | 1,150 |
| `ForkDropsReads` | `BranchFilter = FALSE`, `ForkImport = FALSE` (the code before #3521: the fork imports nothing) | violated `NoFalseBlock` | 1,232 |
| `TreeDrainFenced` | #3521 review F1 and R2-F1 fixed: the settle drain lands after a `/tree`, possibly requeued first, and its stamp is refused | pass | 182,835 |
| `TreeDrainRequeue` | the same with the epoch taken at the settle that dequeues it (round 2): requeued work is credited to the new branch | violated `NoBlindAllow` | 15,543 |
| `TreeDrainUnfenced` | the same, stamp credited (the code before round 2) | violated `NoBlindAllow` | 2,529 |
| `TreeDrainFencedMtime` | mutant of #3520: the fenced drain with the mtime fallback back on (the code before #3520); the formatter write postdates the re-anchor | violated `NoBlindAllow` | 2,528 |
| `ContextSuppress`, `SpanAcrossReads` | #3522 fixed: a newer context-only read, and an edit spanning two reads | pass | 233,415 / 146,000 |
| `SpanSnapshotFix` | #3522 fixed, one- and two-line edits, contextLines 1, another writer (replace/delete/insert), three agent ops | pass | 97,423 |
| `SpanSnapshotFixAnyReloc` | the same relocating from any read that hashes the range | violated `NoStaleAllow` | 24,502 |
| `SpanSnapshotFixNoOwnRecord` | the same without the own-edit read record (the code before #3523, rescue on) | violated `NoStaleAllow` | 6,945 |
| `UnhashedOwnEditRescue`, `UnhashedFormatStamp` | #3525 fixed: no own-edit rescue; the drain credits authorship only | pass | 1,355 / 245 |
| `UnhashedOwnEditRescueOn`, `UnhashedFormatStampOn` | the same with the rescue / the drain's FileTime stamp back (the code before #3525) | violated `NoStaleAllow` | 437 / 101 |
| `AuthorForeign` | #4131 fixed: bash authors a never-read file, another writer changes it, three agent ops | pass | 293 |
| `AuthorForeignNoIdentity` | the same, authorship by `recordWritten` alone (the code before #4187): BashWrite, External, Edit | violated `NoStaleAllow` | 37 |
| `AuthorRewriteForeign` | #4187 F6 P2 fixed: bash, another writer, a one-line bash write, an edit | pass | 400 |
| `AuthorRewriteForeignNoRetire` | the same, the second write re-baselining over the other writer's bytes (round 1 of #4187) | violated `NoStaleAllow` | 204 |
| `AuthorBridgeForeign` | #4187 R2-4 fixed: bash, another writer, a one-line mutation-bridge write, an edit | pass | 374 |
| `AuthorBridgeForeignAdvance` | the same, the bridge write re-baselining over the other writer's bytes (round 2 of #4187, probe A1): BashWrite, External, BridgeWrite, Edit | violated `NoStaleAllow` | 204 |
| `AuthorSettledSweep` | #4210 Q4: unattributed settled-sweep drift cannot create first authorship for a later positional edit | pass | bounded |
| `AuthorBridgeOwn` | #4187 R4-2 no-drop: an owned in-process write licensed by its own call (`OwnCall`, then `OwnWrite`), no other writer, then an edit of the line it wrote. Round 4 keyed the advance on `ExtWrites = 0`, a bound no code observes, so the pass was vacuous (#3802) | pass | — |
| `AuthorOwnExternal` | #4187 R4-2 safety: bash, another writer at an idle phase, the licensed own write, an edit; the call's retire ends the broken authorship and the write does not advance a retired record | pass | — |
| `AuthorOwnUnchecked` | the same with `ownwrite`, the R4-1 mutant and round 4's code: an own write no call licensed re-baselines over the other writer's bytes (BashWrite, External, OwnWriteUnchecked, Edit) | violated `NoStaleAllow` | — |
| `AuthorOwnToctou` | the R4-6 residual, not a fix: a foreign write lands between the call's check and the write it licenses, inside the tool's run (BashWrite, OwnCall, External inflight, OwnWrite, Edit) | violated `NoStaleAllow` | — |
| `AuthorDrainForeign` | #4187 F6 P3 fixed: bash, another writer, the agent_end drain (a whitespace-only format), an edit | pass | 204 |
| `AuthorDrainForeignNoRetire` | the same, the drain re-baselining (round 1 of #4187) | violated `NoStaleAllow` | 120 |
| `AuthorTouch` | #4187 F5 no-drop: another writer's whitespace-only rewrite (a new mtime, the same tokens) keeps bash authorship | pass (all three invariants) | 39 |
| `AuthorOwnOldText` | #4387 fixed: bash authors a never-read file, then the agent's own oldText edits, no other writer; the edit's UNKNOWN-range credit advances the whole-file authorship (`OldTextRetires = FALSE`) | pass (all three invariants) | 51 |
| `AuthorOwnOldTextMove` | the same across `/tree` and `/fork`: the zero-read arm's injected read names the authorship's call (`InjectNamesAuthorship`), so a move keeps it exactly when it keeps the authorship | pass (all four invariants) | 1,034 |
| `AuthorOwnOldTextPre4387` | the same on the code from #4235 until #4387 (both overrides): the own oldText edit retires its own write's authorship, and the next exact oldText edit is refused (BashWrite, Edit, EditRW, Edit) | violated `NoFalseBlock` | 29 |
| `AuthorOwnOldTextForeign` | #4387 round 2, review S3: bash, the own oldText edit, another writer at an idle step, positional edits, `/tree` and turn ends; the injected read keeps refusing the other writer's line after a move | pass (`NoStaleAllow`, `NoBlindAllow`, `NoIdlessAuthoredRead`) | 148,569 |
| `AuthorOwnOldTextForeignPre4387R2` | the same on #4387's round-1 head (`InjectNamesAuthorship` and `OldTextNeedsNamedRead` off): the move drops the id-less injected read and keeps the advanced authorship (BashWrite, Edit, External, Edit, EditRW, Turn, Tree, Edit) | violated `NoStaleAllow` | 37,541 |
| `AuthorOwnOldTextInflight` | #4387 round 2, review S10: the other writer lands while the own oldText edit is in flight, between the host's apply and its tool_result | pass (`NoStaleAllow`, `NoBlindAllow`, `NoIdlessAuthoredRead`) | 217,627 |
| `AuthorOwnOldTextInflightPre4387R2` | the same on the round-1 head | violated `NoStaleAllow` | 23,222 |
| `AuthorOwnOldTextIdless` | #4387 round 2, S12: only an id-less read was there, so the zero-read arm never ran; the UNKNOWN credit leaves an empty scope instead of advancing (`OldTextNeedsNamedRead`) | pass (`NoStaleAllow`, `NoBlindAllow`, `NoIdlessAuthoredRead`) | 693,534 |
| `AuthorOwnOldTextIdlessPre4387R2` | the same with the credit advancing over the id-less read (round 1): after a move the advanced authorship vouches for the in-flight line (IdlessRead, BashWrite, Edit, External, EditRW, Turn, Tree, Edit) | violated `NoStaleAllow` | 184,915 |
| `AuthorOwnOldTextIdlessPipelinePre4387R2` | the same on the pipeline credit before review G3 (`PipelineCreditsOldText`): the pipeline's whole-file credit widens the empty scope the edit's credit left, under the edit's id (IdlessRead, BashWrite, Edit, External, EditRW, Turn, Tree, Edit) | violated `NoStaleAllow` | 188,054 |
| `AuthorOwnOldTextIdlessDrain` | #4387 round 3, review F5 and F6 (S14): S12's empty scope, then the settle drain (`DrainMode = "fenced"`, a whitespace-only format) and a move. The drain holds none of the file's bytes, so it keeps the scope empty (`KeepEmptyScope`) | pass (`NoStaleAllow`, `NoBlindAllow`, `NoIdlessAuthoredRead`) | 2,411,674 |
| `AuthorOwnOldTextIdlessDrainPre4387R3` | the same with the drain widening the empty scope (round 2): after the move the authorship vouches for the in-flight line (IdlessRead, BashWrite, Edit, External, EditRW, Settle, Turn, Drain, Tree, Edit) | violated `NoStaleAllow` | 233,571 |
| `AuthorOwnOldTextIdlessBash` | #4387 round 3, review F5 and F6 (S16): S12's empty scope, then an own bash write of line 1 (`pbash`) and a move. The bash write holds none of the file's bytes, so it keeps the scope empty | pass (`NoStaleAllow`, `NoBlindAllow`, `NoIdlessAuthoredRead`) | 842,992 |
| `AuthorOwnOldTextIdlessBashPre4387R3` | the same with the bash write widening the empty scope (round 2) (IdlessRead, BashWrite, Edit, External, EditRW, PartialBashWrite, Turn, Tree, Edit) | violated `NoStaleAllow` | 264,757 |
| `AuthorInjectIdlessPre4387R2` | review F2: the injected read of round 1 names no tool call | violated `NoIdlessAuthoredRead` | 6 |
| `AuthorOwnOldTextForeignNoIdentity` | the #4235 code's injection rule (`ZeroReadInjects` off) with `AuthorIdentity = FALSE`: with no read to check, the advanced authorship vouches for the other writer's line, so the identity clause is what refuses it | violated `NoStaleAllow` | 61 |
| `BashAuthoredPre4387` | the #4387 sibling: `BashAuthored` on the code from #4235 until #4387, which dropped the zero-read injection for every authorship (55fa5210c); the own positional edit's read then shadows the authorship and an edit of another line is refused (BashWrite, Edit, EditRW, Edit). The code since #4387 injects again over a whole-file authorship only | violated `NoFalseBlock` | 30 |
| `AuthorBranch` | #3603 fixed: bash, `/tree` or `/fork`, an edit; the kept branch shows the write | pass (all three invariants) | 303 |
| `AuthorBranchCleared` | the same, every move clearing authorship (the code before #4187) | violated `NoFalseBlock` | 146 |
| `AuthorBranchExt` | #3603 with another writer before or after the move | pass | 1,833 |
| `FailedReadFork` | #4185 round 2: reads, a read that errors and oldText edits across `/fork`; the errored read's capture is dropped at its result, and would carry no identity anyway. Positional edits are left out: an oldText edit records no own-edit read (#3760), so a positional re-edit of its line is the known refused re-edit, not this change's | pass | 1,194 |
| `FailedReadForkCredited` | the same on #4185's round-1 head (`ProvisionalCredit = TRUE`, `RevokeFailedRead = FALSE`): the capture crosses `/fork` under the transcript identity and the zero-read check lets a blind oldText edit through | violated `NoBlindAllow` | 10 |
| `FailedReadLive` | the same on master before #4185 (`RevokeFailedRead = FALSE`), no move: the capture alone satisfies the zero-read check | violated `NoBlindAllow` | 9 |
| `BlockedRead` | #4185 round 4: reads, a read a later extension blocks, and oldText edits in one run; the capture is released at the blocked call's `tool_execution_end` (`BlockRelease = "end"`), and a delivered read keeps licensing its exact edit (`NoFalseBlock`) | pass | 307 |
| `BlockedReadLive` | the same on #4185's round-3 head (`BlockRelease = "run"`): the capture outlives its call until the run boundary, and an oldText edit in between is a blind allow (`BlockedReadCall`, `BlockedReadEnd`, `Edit`) | violated `NoBlindAllow` | 17 |

`OwnEditReloc` sets `CreationHandlerEvidence =
FALSE`, so the creation-read race `CreationAtResult` documents cannot mask the
relocation check.

The investigation's configs for the candidate fixes of #3520
(`AllFixes`, `AllFixesCtx`, `ForkAtBoundary`,
`ForkImportWholeRecord`, `OwnEditRecorded*`) are not here; each arrives with
its fix. #3520's `NoMtimeAuthored` is the flipped `MtimeAuthored` and
`MtimeAuthoredNew`. #3525's `UnhashedFix` is the flipped `UnhashedOwnEditRescue` and
`UnhashedFormatStamp`; its `OwnEditRescueContext` (the hashed case, a hybrid
with the #3522 fix on) is not added, since `SpanSnapshotFix` now checks
contextLines 1 with another writer and the rescue off. The four-op
`SpanSnapshotFix` (1,676,422 distinct states, 42 s) was checked once, at the
head that added it, and is not in CI.

## Replays

`tests/clients/read-guard-conversation-evidence.test.ts` replays the fixed
configs through the real `handleToolCall` / `handleToolResult`, with pi's real
`read` tool. The case names end with the config they replay, for example
"allows re-editing the line the agent just wrote (OwnReEdit)". The #3522
replays (`ContextSuppress`, `SpanAcrossReads`, `SpanSnapshotFixAnyReloc`) are in
the `#3522` block of the same file.

## Limits

- One file, one agent tool at a time. Parallel batches are not modelled (pi
  runs every `tool_call` of a batch before any tool executes), nor is #3506's
  autofix-versus-concurrent-edit race. In a batch, a read's capture is held
  while the read is in flight, so it satisfies the zero-read check of an
  oldText edit in the same batch (unchanged by #4185). A blocked read's
  `tool_execution_end` is emitted inside pi's prepare loop, before the next
  call's `tool_call`, so its capture is released before any sibling sees it
  (`tests/real-harness/read-guard-moves.test.ts`, "refuses an edit in the same
  message as a blocked read").
- FileTime detects every write. Real mtime/ctime/size can miss an equal-size
  rewrite inside one timestamp tick.
- No clock. The own-edit rescue (its 120 s window and its same-millisecond
  tie, #3523) and the range-stale 60 s grace it enabled are deleted (#3525);
  `OwnEditRescue = TRUE` models the rescue with its window always open.
- An own edit's `recordWritten` stamps FileTime here (`EditRW`). Since #3525
  the code skips that stamp when FileTime had moved at the edit's check
  (`ReadGuard.fileTimeMoved`, carried as `ToolCallAttribution.fileTimeStale`),
  so the model explores more fresh-FileTime states than the code reaches.
  With `Hashes` global the stamp only decides whether a later edit meets the
  FileTime gate or the per-line gate, and those agree on every allow; it can
  make a relocation reachable, which is content-verified. OldText edits, where
  it decides an allow, are out of scope (above);
  `tests/clients/read-guard-conversation-evidence.test.ts` replays that case
  ("keeps another writer's change stale after an oldText edit passed it
  (R4)").
- Not modelled, and covered by replays in
  `tests/clients/read-guard-conversation-evidence.test.ts` only: R4 (the
  own-edit stamp decided by `fileTimeMoved` at the check; see above), the
  own-edit read's `stampFileTime: false`, a synthetic dispatch carrying its
  decision (`_ownWriteStamp`) and the settled sweep. A partial apply is an
  ordinary oldText edit since #5120: pi's edit writes the matched subset. Bash writes, LSP rename and code-action
  applies on the direct branch (the no-context bridge fallback still stamps
  until #3865) and the format service credit authorship and leave FileTime:
  for FileTime and hashes that is the model's "another writer", and the
  `written` they add is not modelled for them. Since #4187 the mutation
  bridge's producers (`observed`, `ast_grep_replace`, co-process
  extensions), the observed dispatch's refresh and a read-bridge range read
  credit authorship or coverage and leave FileTime too (#3865); they are not
  modelled either.
- The immediate autofix's `recordWritten` still stamps FileTime (`WriteRW2`),
  including when the attachment was withheld (the agent never saw the
  post-fix bytes). Its unhashed stale allow is a named residual of #3525.
- The attachment record and the `recordWritten` before it are one step here.
  In the code they are separated by the pipeline's analysis; the record
  leaves FileTime to `recordWritten`, which the replays pin.
- Authorship is whole-file here. A range scope (#4210's `authoredRanges`)
  is modelled only as the empty scope an UNKNOWN credit leaves (`empty`),
  which vouches for no line. A positional edit keeps it empty here; the
  code composes the edit's produced lines into it, which is looser and
  still bounded by bytes the conversation holds. Since #4387 round 3 the
  code applies one rule at `creditAuthorship`: the scope after a credit is
  what the credit holds plus what it may keep, so no credit widens a scope
  past the lines it produced (`KeepEmptyScope`). A native write's creation
  read vouches for the whole file instead. An UNKNOWN credit keeps a range
  or whole-file scope only while a read that names a call bounds it;
  otherwise it leaves an empty scope. The replays pin it ("#4387 S8",
  "#4387 S13", "#4387 S15b").
- `OldTextNeedsNamedRead` is the model's oldText edit only. In the code
  the same condition covers every UNKNOWN credit that may advance an
  authorship, an observed tool's too. The dispatcher replays pin it
  ("#4387 S12", "#4387 S17").
- Since #4387 round 2 (review G3) the pipeline's whole-file credit no
  longer follows an oldText edit (`PipelineCreditsOldText`). Over an
  existing authorship it widened the edit credit's empty scope
  (`AuthorOwnOldTextIdlessPipelinePre4387R2`). Over a file with no
  authorship it made an id-less record that no modelled verdict consults:
  an allowed oldText edit implies a read, and every move drops an id-less
  record. Probe configs over `rread`, `oedit`, `edit` and both moves passed
  `NoStaleAllow` with and without it.
- The pipeline's whole-file credit after it rewrote the bytes (a format or
  autofix of the edited file) is not modelled. It holds none of the bytes,
  so since #4387 round 3 it keeps a range or empty scope (the same
  `KeepEmptyScope` rule as the drain); the replay "#3865" pins it for an
  observed tool's partial credit.
- An injected read is unhashed past `READ_HASH_MAX_LINES` (3,000 lines) in
  the code; `Hashes` is global here. Such a file blocks every read-path edit,
  before a move and after it, which fails closed.
- Symbol (LSP-expanded) coverage, search-hit credits, bash read spans, the
  record and file caps, idle eviction, and
  exemptions are not modelled.
- The host rejects edits past EOF, so the model does not count them.
- The TOCTOU between `checkEdit` at tool_call and the host's positional apply
  is not modelled.
- A foreign write between a `tool_call` check and the write it licenses is
  credited, because the check runs before the write (#4187 R4-6,
  `AuthorOwnToctou.cfg`): an owned in-process tool (`ast_grep_replace`, an
  `lsp_navigation` rename, `lens_diagnostic_mark`'s suppress) can have another
  writer's bytes land inside its own run, and its `recordWritten` then
  advances the authorship over bytes no check saw. It is inherent to a
  pre-write check, and nothing after the write re-checks it. The code has the
  same window; the orchestrator files it rather than this change fixing it.
- Authorship is whole-file content identity, so another writer's change of
  any line refuses a zero-read edit of every line: the `Author*` configs with
  another writer do not check `NoFalseBlock` (the accepted cost, one re-read).
  A non-whitespace drain format of a zero-read authored file is a stale allow
  on the formatted line (`FormatDrain = "replace"` with `bash`): the drain
  credits authorship by design (#3525), so the `Author*` configs use the
  whitespace-only `"ws"` formatter. Recorded as a residual on #4187.
  `BashAuthored` stays at three ops: its four-op false block is in the
  FileTime arm after the edit's creation read, not in the authorship arm.
- `/fork` and `/tree` only reach "before the current prompt"
  (`BeforePrompt`, `r.g < turnNo`), and the model's records are matched to
  the branch exactly. The code matches a record to the branch by its tool
  call's `toolResult` on `getBranch()`, which also covers mid-turn targets,
  forward and sibling moves, `/clone` and resume; those are replayed through
  pi's real runtime in `tests/index-3521-fork-tree-witness.test.ts`. The
  accepted residual there, a provider that reuses tool-call ids across
  branches, is not modelled. Clearing the edit history at a move
  (`lastEditOk' = FALSE`) only mattered to the own-edit rescue, which #3525
  deleted.
- `SettleDue` keeps every boundary out until `Settle` has captured the
  branch epoch: pi marks the run inactive and then invokes the
  `agent_settled` handlers, so pi-lens's handler captures before any `/tree`
  can land. An extension whose `agent_settled` handler runs before
  pi-lens's and awaits long enough for a `/tree` breaks that ordering, and
  the drain's stamp is then credited (mutating the gate away violates
  `TreeDrainFenced`). The settled sweep is one more deferred writer with the
  same fence and, since #3525, the same authorship-only `recordWritten`; the
  model's drain stands for both. The actionable-warning quick fix is a third
  (#3676): it acts on report entries, so its work is "queued" when the entry
  is built (its epoch is the entry's, aged to the oldest across a merge), and
  a settle that skips it (a cold LSP) is `Requeue`. Before #3676 it took the
  epoch at the settle that applied it, which is `DrainMode = "settle"`
  (`TreeDrainRequeue`, violated `NoBlindAllow`); since, it is `"fenced"`
  (`TreeDrainFenced`). The oldest-epoch merge and the unstamped-entry case are
  not modelled; both only withhold credit.

## Bridge binding recovery (#5920)

`ReadBinding.tla` covers the binding gate separately from FileTime and range
checks. `BindingRecovery` explores up to two writes, including external-then-own.
Only a native write (including a FileTime-stamping partial write) refreshes,
with a matching pre-image and saved post-write hash. An external write may
interleave before the record; a mismatch keeps the stale binding. Async
writers never refresh.
The model admits accounted bytes after such a write or
a newer delivered whole-file snapshot. Partial, provisional and stale
snapshots never account for an external write. `BindingBeforeOwnRefresh` and
`BindingBeforeWholeFallback` each violate `NoFalseBindingBlock`, preserving
the pre-fix recovery failures. Byte limits and binding-capture I/O failures
remain runtime tests. `BindingBeforePostWrite` violates
`NoUnaccountedAllow` when the saved post-write comparison is disabled.

The four binding config prices and distinct-state counts in
`scripts/tla-model-costs.json` come from
`5920-binding-measurements.txt`. Its `command` records the TLC invocation;
each row retains its raw output. The binding-cost pin in
`tests/config/tla-models-shard-workflow.test.ts` checks that the table retains
those measurements.
