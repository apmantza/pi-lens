------------------------ MODULE TurnStateWorklist ------------------------
(***************************************************************************)
(* The project turn-end worklist, `turn-state.json`                       *)
(* (clients/cache-manager.ts), across owners in different processes.      *)
(* Issue #5987.                                                            *)
(*                                                                         *)
(* One file holds an envelope (`files` plus `owner`) and a map of          *)
(* partitions (`sessions[<id>]`). Each owner is one session in one         *)
(* process: a pi session id or an MCP server (`mcp-<pid>`). Each owner     *)
(* edits its own file, so a file covered by a turn end has one rightful   *)
(* owner.                                                                  *)
(*                                                                         *)
(* Actors:                                                                 *)
(*  - Write(o): `addModifiedRange` from o's tool_result, warm analyze or   *)
(*    `pilens_turn_end files`;                                             *)
(*  - TurnEnd(o): `handleTurnEnd` for o, which covers o's worklist and     *)
(*    clears it (`clearTurnState`);                                         *)
(*  - Crash(o): o's process exits with no turn end (quit, SIGKILL, a cold  *)
(*    hook's one-shot process);                                             *)
(*  - Prune(o): an ended owner's partition goes once its last write is     *)
(*    past the 30-minute TTL (`readTurnStateEnvelope`); a live owner's     *)
(*    never does (#5994 F1). An owner lives while its process does,        *)
(*    whatever its kind and however long since its last write (r3).        *)
(*                                                                         *)
(* An envelope is "foreign live" to o when another owner holds it with     *)
(* files and that owner's process is alive, and "ended" when its owner's   *)
(* process is gone (`getTurnStateAccess`: foreign-live, available).        *)
(*                                                                         *)
(* Switches (TRUE is shipped, #5987):                                      *)
(*  - Partition: a writer beside a foreign-live envelope keeps its edit in *)
(*    its own partition and its turn end covers that partition. FALSE is  *)
(*    the pre-fix refusal: the edit is dropped and the turn end returns.  *)
(*  - EvictOnClaim: a writer claiming an ended owner's envelope starts     *)
(*    from no files. FALSE adopts them.                                     *)
(*  - ClearKeepsPartitions: the envelope owner's clear keeps every         *)
(*    partition. FALSE rebuilds the file without them.                      *)
(*  - PruneEndedOnly: Prune takes only an ended owner's partition. FALSE   *)
(*    is #5994 r2: an owner of the pruning process was judged by its last  *)
(*    write, so an idle gap of a live owner aged its partition out.         *)
(*                                                                         *)
(* Invariants:                                                             *)
(*  - NoLostEdit: every edit of a live owner that its turn end has not    *)
(*    covered is in that owner's own worklist;                             *)
(*  - NoForeignCover: a turn end covers only its own owner's files.        *)
(***************************************************************************)
EXTENDS FiniteSets

CONSTANTS
    Owners,               \* owner identities; each edits the file named for it
    None,                 \* no envelope owner
    Partition,            \* BOOLEAN
    EvictOnClaim,         \* BOOLEAN
    ClearKeepsPartitions, \* BOOLEAN
    PruneEndedOnly        \* BOOLEAN

VARIABLES
    env,       \* envelope owner, or None
    envFiles,  \* envelope files
    hasPart,   \* owners holding a partition
    part,      \* partition files per owner
    alive,     \* owners whose process lives
    edited,    \* ghost: files each owner edited and its turn end has not covered
    covered    \* ghost: files each owner's turn ends covered

vars == <<env, envFiles, hasPart, part, alive, edited, covered>>

Files == Owners

TypeOK ==
    /\ env \in Owners \cup {None}
    /\ envFiles \subseteq Files
    /\ hasPart \subseteq Owners
    /\ part \in [Owners -> SUBSET Files]
    /\ alive \subseteq Owners
    /\ edited \in [Owners -> SUBSET Files]
    /\ covered \in [Owners -> SUBSET Files]

ForeignLive(o) == env \notin {o, None} /\ envFiles # {} /\ env \in alive
Ended(o) == env \notin {o, None} /\ env \notin alive
OnPartition(o) == o \in hasPart \/ (Partition /\ ForeignLive(o))

Worklist(o) ==
    IF o \in hasPart THEN part[o]
    ELSE IF env = o THEN envFiles ELSE {}

Init ==
    /\ env = None
    /\ envFiles = {}
    /\ hasPart = {}
    /\ part = [o \in Owners |-> {}]
    /\ alive = Owners
    /\ edited = [o \in Owners |-> {}]
    /\ covered = [o \in Owners |-> {}]

Write(o) ==
    /\ o \in alive
    /\ edited' = [edited EXCEPT ![o] = @ \cup {o}]
    /\ UNCHANGED <<alive, covered>>
    /\ IF OnPartition(o)
          THEN /\ part' = [part EXCEPT ![o] = @ \cup {o}]
               /\ hasPart' = hasPart \cup {o}
               /\ UNCHANGED <<env, envFiles>>
       ELSE IF ForeignLive(o)
          THEN UNCHANGED <<env, envFiles, hasPart, part>>
       ELSE IF Ended(o) /\ EvictOnClaim
          THEN /\ env' = o
               /\ envFiles' = {o}
               /\ UNCHANGED <<hasPart, part>>
       ELSE /\ env' = o
            /\ envFiles' = envFiles \cup {o}
            /\ UNCHANGED <<hasPart, part>>

\* The envelope owner's clear, after its turn end or an eviction.
ClearEnvelope(o) ==
    /\ env' = o
    /\ envFiles' = {}
    /\ IF ClearKeepsPartitions
          THEN UNCHANGED <<hasPart, part>>
          ELSE /\ hasPart' = {}
               /\ part' = [p \in Owners |-> {}]

TurnEnd(o) ==
    /\ o \in alive
    /\ UNCHANGED alive
    /\ IF OnPartition(o)
          THEN /\ covered' = [covered EXCEPT ![o] = @ \cup part[o]]
               /\ edited' = [edited EXCEPT ![o] = @ \ part[o]]
               /\ hasPart' = hasPart \ {o}
               /\ part' = [part EXCEPT ![o] = {}]
               /\ UNCHANGED <<env, envFiles>>
       ELSE IF ForeignLive(o)
          THEN UNCHANGED <<env, envFiles, hasPart, part, edited, covered>>
       ELSE IF Ended(o)
          THEN /\ ClearEnvelope(o)
               /\ UNCHANGED <<edited, covered>>
       ELSE LET mine == IF env = o THEN envFiles ELSE {}
            IN /\ covered' = [covered EXCEPT ![o] = @ \cup mine]
               /\ edited' = [edited EXCEPT ![o] = @ \ mine]
               /\ ClearEnvelope(o)

Crash(o) ==
    /\ o \in alive
    /\ alive' = alive \ {o}
    /\ edited' = [edited EXCEPT ![o] = {}]
    /\ UNCHANGED <<env, envFiles, hasPart, part, covered>>

\* FALSE: an idle live owner is as prunable as an ended one.
Prune(o) ==
    /\ (o \notin alive \/ ~PruneEndedOnly)
    /\ o \in hasPart
    /\ hasPart' = hasPart \ {o}
    /\ part' = [part EXCEPT ![o] = {}]
    /\ UNCHANGED <<env, envFiles, alive, edited, covered>>

Next ==
    \E o \in Owners :
        Write(o) \/ TurnEnd(o) \/ Crash(o) \/ Prune(o)

Spec == Init /\ [][Next]_vars

NoLostEdit == \A o \in alive : edited[o] \subseteq Worklist(o)

NoForeignCover == \A o \in Owners : covered[o] \subseteq {o}
=============================================================================
