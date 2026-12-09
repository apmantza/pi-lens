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
- **Prune.** The 30-minute TTL drops an ended owner's partition.

## Invariants

- `NoLostEdit`: every edit of a live owner that its turn end has not covered
  is in that owner's own worklist.
- `NoForeignCover`: a turn end covers only its own owner's files.

## Configs

| Config | Expect | What it shows |
| --- | --- | --- |
| `Shipped.cfg` | pass | the #5987 shape |
| `PreFix.cfg` | violated `NoLostEdit` | the refused write and the early-return turn end |
| `NoPartition.cfg` | violated `NoLostEdit` | the partition alone carries the second owner |
| `AdoptOnClaim.cfg` | violated `NoForeignCover` | a claim kept an ended owner's files (the cold hook's dead pid) |
| `ClearDropsPartitions.cfg` | violated `NoLostEdit` | the envelope owner's clear wiped another owner's pending edit |

## Not modelled

The same-process pi handoff and the concurrent-secondary partition
(`session-lifecycle`), the 16-partition cap, and the unlocked cross-process
read-modify-write of the file: two processes writing within one read and
write can lose one of the writes. That window is a hypothesis with no
reproduction (#5987 hand-back).
