# Turn-state worklist model

A TLA+ model of the project turn-end worklist, `turn-state.json`
(`clients/cache-manager.ts`), shared by every pi session and MCP server on a
project. Every config states its expected verdict on its first line, and the
`TLA+ models` CI job (`node scripts/check-tla-models.mjs`) checks them all.

Issue: #5987 (a second live session's edits dropped from the worklist, and
its turn end covered 0 files).

## What the model covers

- **Owners.** Each owner is one session in one process: a pi session id or an
  MCP server (`mcp-<pid>`). Each owner edits a file of its own, so a covered
  file has one rightful owner.
- **The file.** An envelope (`files` and `owner`) and a partition per owner
  (`sessions[<id>]`).
- **Write.** `addModifiedRange`. A writer with a partition, or one that meets
  an envelope another live owner holds with files, writes its partition
  (`Partition`). A writer that claims an envelope whose owner's process ended
  starts from no files (`EvictOnClaim`). Otherwise it claims the envelope.
- **TurnEnd.** `handleTurnEnd` covers the owner's own worklist (its partition,
  or the envelope it holds) and clears it. Beside an ended owner's envelope it
  evicts that envelope. The envelope owner's clear keeps every partition
  (`ClearKeepsPartitions`).
- **Crash.** A process exits with no turn end. Its edits are no longer owed.
- **Claim.** A pi primary's turn_start claim (`claimPrimaryTurnState`) takes
  an ended or empty envelope while the claimant may hold a partition: a
  session resumed in a new process whose partition from the exited process is
  still on file (#5994 r3, T-CB5yt). The claim folds that partition into the
  envelope and removes it (`FoldOnClaim`). The owner that holds the envelope
  works on the envelope alone: its writes, its turn end and its clear. The
  model lets any owner claim any ended envelope, a superset of the code's
  arms, which admit only a predecessor of the claiming process or an empty
  envelope.
- **Prune.** An ended owner's partition goes once its last write is past
  the 30-minute TTL; every partition write restamps it (#5994 F1). A live
  owner's partition never goes (`PruneEndedOnly`). An owner lives while its
  process does, of any kind: the code compares the owner's pid with its own
  and probes any other pid, and never reads the last write to judge a live
  owner (#5994 r2 V2).

## Invariants

- `NoLostEdit`: every edit of a live owner that its turn end has not covered
  is in that owner's own worklist.
- `NoForeignCover`: a turn end covers only its own owner's files.
- `HolderHasNoPartition`: the owner that holds the envelope has no partition,
  so no worklist of a holder goes unread (`Shipped.cfg` checks it).

## Configs

| Config | Expect | What it shows |
| --- | --- | --- |
| `Shipped.cfg` | pass | the #5987 shape |
| `PreFix.cfg` | violated `NoLostEdit` | the refused write and the early-return turn end |
| `NoPartition.cfg` | violated `NoLostEdit` | the partition alone carries the second owner |
| `AdoptOnClaim.cfg` | violated `NoForeignCover` | a claim kept an ended owner's files (the cold hook's dead pid) |
| `ClearDropsPartitions.cfg` | violated `NoLostEdit` | the envelope owner's clear wiped another owner's pending edit |
| `PruneByLastWrite.cfg` | violated `NoLostEdit` | #5994 r2: an owner of the pruning process judged by its last write lost its idle partition |
| `ClaimKeepsPartition.cfg` | violated `NoLostEdit` | #5994 r3: a claim left the claimant's partition beside the envelope it took, and no turn end of the holder read it |

## Not modelled

- The same-process pi handoff and the concurrent-secondary partition
  (`session-lifecycle`), including a departed primary's partition that its
  in-process successor takes at turn_start, and the predecessor's envelope
  files that successor replays (#4751). `Claim` drops those as an ended
  owner's files.
- The 16-partition cap: a 17th owner evicts the partition with the oldest
  last write.
- The MCP turn-end wall (3 s). The tool answers that the wall cut the pass
  and how many files the reply did not cover; the abandoned pass keeps
  running and still covers and clears the worklist afterwards, so for the
  model it is a late `TurnEnd(o)`.
- The unlocked cross-process read-modify-write of the file. Two processes
  writing within one read and write can lose one of the writes. The review
  of #5994 measured it (an accepted residual there); the planned fix moves
  turn-state onto `commitDurableStore`.
