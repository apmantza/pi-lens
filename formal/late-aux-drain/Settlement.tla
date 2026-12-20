----------------------------- MODULE Settlement -----------------------------
(***************************************************************************)
(* Final settlement drain (#6369 + #6094 slice 1).                         *)
(*                                                                         *)
(* One appended custom_message entry and one continuation may leave the    *)
(* settle path, at the tail of the message stream; the injected transcript *)
(* prefix is never rewritten. The auxiliary pair resolves as before         *)
(* (#6369). The settling session's OWN primary pair is taken too           *)
(* (#6094 slice 1): a publication newer than its floor delivers (a clean   *)
(* empty answer consumes the pair, a non-blocking answer delivers a part   *)
(* and consumes it, a blocking answer records a blocker, delivers a part   *)
(* and KEEPS the pair watermarked with that publication so a later clean   *)
(* publication can release the commit gate). A standing answer that does   *)
(* not clear the supersede floor never consumes the pair. A FOREIGN        *)
(* session's primary pair stays in the store, unprobed. An uncollected own *)
(* primary pair (no superseding answer at the bound, or an abort) is       *)
(* restored and records exactly one primary gap.                           *)
(***************************************************************************)
EXTENDS Naturals, Sequences
CONSTANT Bound
VARIABLES phase, time, answer, primary, entries, continues, gaps, primaryGaps, prefix, live
vars == <<phase, time, answer, primary, entries, continues, gaps, primaryGaps, prefix, live>>

Init == /\ phase = "turn" /\ time = 0 /\ answer = "pending"
        /\ primary \in {"absent", "foreign", "own-none", "own-standing",
                        "own-unsettled", "own-clean", "own-warning", "own-blocker"}
        /\ entries = <<>> /\ continues = 0 /\ gaps = 0 /\ primaryGaps = 0
        /\ prefix = <<"earlier-injection">> /\ live = TRUE
Publish == /\ phase \in {"turn", "settle"} /\ answer = "pending"
           /\ answer' \in {"finding", "clean", "unattributed"}
           /\ UNCHANGED <<phase, time, primary, entries, continues, gaps, primaryGaps, prefix, live>>
TurnEnd == /\ phase = "turn" /\ phase' = "settle"
           /\ UNCHANGED <<time, answer, primary, entries, continues, gaps, primaryGaps, prefix, live>>
Tick == /\ phase = "settle" /\ time < Bound /\ time' = time + 1
        /\ UNCHANGED <<phase, answer, primary, entries, continues, gaps, primaryGaps, prefix, live>>
Abort == /\ phase = "settle" /\ live /\ live' = FALSE
         /\ UNCHANGED <<phase, time, answer, primary, entries, continues, gaps, primaryGaps, prefix>>

PrimaryOutcome(p, liveNow) ==
  IF p = "absent" THEN "absent"
  ELSE IF p = "foreign" THEN "foreign"
  ELSE IF ~liveNow THEN "own-restored-abort"
  ELSE IF p = "own-none" THEN "own-restored-none"
  ELSE IF p = "own-standing" THEN "own-restored-standing"
  ELSE IF p = "own-unsettled" THEN "own-restored-unsettled"
  ELSE IF p = "own-clean" THEN "own-consumed-clean"
  ELSE IF p = "own-warning" THEN "own-consumed-part"
  ELSE "own-kept"
PrimaryPart(o) == o \in {"own-consumed-part", "own-kept"}
PrimaryGap(o) == o \in {"own-restored-none", "own-restored-standing",
                        "own-restored-unsettled", "own-restored-abort"}
PrimaryResolvable == primary \in {"absent", "foreign", "own-clean", "own-warning", "own-blocker"}

Resolve(auxPart, auxGap) ==
  LET o == PrimaryOutcome(primary, live)
      part == auxPart \/ PrimaryPart(o)
  IN /\ primary' = o
     /\ primaryGaps' = IF PrimaryGap(o) THEN 1 ELSE primaryGaps
     /\ entries' = IF part THEN <<"late-entry">> ELSE entries
     /\ continues' = IF part THEN 1 ELSE 0
     /\ gaps' = IF auxGap THEN 1 ELSE gaps
     /\ phase' = "done"
     /\ UNCHANGED <<time, answer, prefix, live>>
Drain == /\ phase = "settle" /\ live /\ answer \in {"finding", "clean"}
         /\ (PrimaryResolvable \/ time = Bound)
         /\ Resolve(answer = "finding", FALSE)
BoundReached == /\ phase = "settle" /\ time = Bound /\ live
                /\ answer \in {"pending", "unattributed"}
                /\ Resolve(FALSE, TRUE)
Stop == /\ phase = "settle" /\ ~live
        /\ Resolve(FALSE, FALSE)
Next == Publish \/ TurnEnd \/ Tick \/ Abort \/ Drain \/ BoundReached \/ Stop
Spec == Init /\ [][Next]_vars
TailOnly == prefix = <<"earlier-injection">>
ContinueWithEntry == continues = Len(entries) /\ continues <= 1
NoUnattributedClean == (phase = "done" /\ live /\ answer = "unattributed") => gaps = 1
NoCancelledGap == ~live => gaps = 0
NoSilentBound == (phase = "done" /\ live /\ answer = "pending") => gaps = 1
PrimaryGapMeansRestored == (phase = "done" /\ primaryGaps = 1) =>
  primary \in {"own-restored-none", "own-restored-standing",
               "own-restored-unsettled", "own-restored-abort"}
PrimaryRestoredGapped == (phase = "done" /\ primary \in
  {"own-restored-none", "own-restored-standing",
   "own-restored-unsettled", "own-restored-abort"}) => primaryGaps = 1
PrimaryStandingNotDelivered == (phase = "done" /\ primary = "own-restored-standing") =>
  primaryGaps = 1 /\ (IF answer = "finding" THEN continues = 1 ELSE continues = 0)
PrimarySupersedingDelivered == (phase = "done" /\
  primary \in {"own-consumed-clean", "own-consumed-part", "own-kept"}) => primaryGaps = 0
PrimaryForeignUntouched == (phase = "done" /\ primary = "foreign") =>
  primaryGaps = 0 /\ (IF live /\ answer = "finding" THEN continues = 1 ELSE continues = 0)
PrimaryBlockKept == (phase = "done" /\ primary = "own-kept") =>
  continues = 1 /\ primaryGaps = 0
PrimaryPartDelivered == (phase = "done" /\
  primary \in {"own-consumed-part", "own-kept"}) => continues = 1
PrimaryJoinedEntry == (phase = "done" /\ answer = "finding" /\
  primary \in {"own-consumed-part", "own-kept"}) =>
  Len(entries) = 1 /\ continues = 1
=============================================================================
