------------------------------ MODULE PullAnswer ------------------------------
(* #6114/#6115. One document, two sources, a replacement and a later partial round.
   Arrays are identities: a full slice write rebuilds the union (stamp 0),
   while unchanged retains its slice. A complete round dates the union and
   its finding slices. Retirement takes a subset without renewing the date.
   `proof` is a ghost date for the surviving answer, independent of array stamps.
   The round covers both receipt orders, full/unchanged/failed replies, edit
   and refresh invalidation, old versus during-wait slices, both wait modes,
   push empty/finding/pending, and empty/non-empty source retirement.
   The pull-only schedule uses nominal offsets in ms: refresh 30, stale reply
   100 (start of hold), replacement 170, finding receipt 300, arm 100+250=350,
   store 450, quiet window ends 600. The store starts the only quiet timer.
   Readiness is fixed ready, and no second concurrent document is represented. *)
EXTENDS Naturals, Sequences
CONSTANT Mutant
ASSUME Mutant \in {"none", "noPending", "dropRetireStamp", "oldSlice", "renewRetire"}
S == {"bare", "semantic"}
Values == {"missing", "empty", "finding"}
VARIABLES scenario, phase, sources, slices, stamps, unionStamp, proof,
          baseline, remaining, fullSeen, failed, push, pending, pullOnly,
          settled, verdict, decisionFresh
vars == <<scenario, phase, sources, slices, stamps, unionStamp, proof,
          baseline, remaining, fullSeen, failed, push, pending, pullOnly,
          settled, verdict, decisionFresh>>
Init ==
    /\ scenario \in {"round", "schedule"}
    /\ phase = 0
    /\ sources = S
    /\ slices \in [S -> {"empty", "finding"}]
    /\ stamps = [s \in S |-> 1]
    /\ unionStamp = 1
    /\ proof = 1
    /\ baseline = 1
    /\ remaining = {}
    /\ fullSeen = FALSE
    /\ failed = FALSE
    /\ push \in (IF scenario = "schedule" THEN {"empty"} ELSE {"empty", "finding"})
    /\ pending \in (IF scenario = "schedule" THEN {FALSE} ELSE BOOLEAN)
    /\ pullOnly \in (IF scenario = "schedule" THEN {TRUE} ELSE BOOLEAN)
    /\ settled = FALSE
    /\ verdict = "none"
    /\ decisionFresh = FALSE
HasFinding == \E s \in sources : slices[s] = "finding"
FreshSlice == \E s \in sources : slices[s] = "finding" /\ stamps[s] > baseline
Complete == \A s \in sources : slices[s] /= "missing"
PullReady == (~HasFinding /\ unionStamp > baseline /\ Complete) \/
             (\E s \in sources : slices[s] = "finding" /\
                 (Mutant = "oldSlice" \/ stamps[s] > baseline))
ActualFresh == (proof > baseline /\ Complete) \/ FreshSlice
CanAnswer == PullReady \/ (~pullOnly /\ push = "finding")
PendingAllows == ~pending \/ HasFinding \/ Mutant = "noPending"

(* Begin a wait with a foreground failure. A replacement can be an ordinary
   pull, or be sent after an edit/refresh invalidated every earlier slice. *)
Begin ==
    /\ scenario = "round" /\ phase = 0
    /\ \E invalidate \in BOOLEAN :
          /\ slices' = IF invalidate THEN [s \in S |-> "missing"] ELSE slices
          /\ stamps' = IF invalidate THEN [s \in S |-> 0] ELSE stamps
          /\ unionStamp' = IF invalidate THEN 0 ELSE unionStamp
          /\ proof' = IF invalidate THEN 0 ELSE proof
    /\ remaining' = S /\ phase' = 1
    /\ UNCHANGED <<scenario, sources, baseline, fullSeen, failed, push,
                   pending, pullOnly, settled, verdict, decisionFresh>>
Reply(s, kind, value) ==
    /\ scenario = "round" /\ phase = 1 /\ s \in remaining
    /\ LET nextSlices == IF kind = "full" THEN [slices EXCEPT ![s] = value] ELSE slices
           nextRemaining == remaining \ {s}
           isFull == kind = "full"
           isFailed == failed \/ kind = "failed"
           complete == nextRemaining = {} /\ ~isFailed /\ (fullSeen \/ isFull) /\
                       (\A t \in sources : nextSlices[t] /= "missing")
       IN /\ slices' = nextSlices
          /\ stamps' = IF complete THEN [t \in S |-> IF nextSlices[t] = "finding" THEN 2 ELSE 0]
                        ELSE IF isFull THEN [stamps EXCEPT ![s] = IF value = "finding" THEN 2 ELSE 0]
                        ELSE stamps
          /\ unionStamp' = IF complete THEN 2 ELSE IF isFull THEN 0 ELSE unionStamp
          /\ proof' = IF complete THEN 2 ELSE IF isFull THEN 0 ELSE proof
          /\ remaining' = nextRemaining
          /\ fullSeen' = (fullSeen \/ isFull)
          /\ failed' = isFailed
          /\ phase' = IF nextRemaining = {} THEN 2 ELSE 1
    /\ UNCHANGED <<scenario, sources, baseline, push, pending, pullOnly,
                   settled, verdict, decisionFresh>>
(* After a complete replacement one source answers empty and the other fails.
   Only a finding on the untouched source still has independent evidence. *)
LaterPartial(s) ==
    /\ scenario = "round" /\ phase = 2 /\ proof > baseline
    /\ slices' = [slices EXCEPT ![s] = "empty"]
    /\ stamps' = [stamps EXCEPT ![s] = 0]
    /\ unionStamp' = 0
    /\ proof' = IF \E t \in sources \ {s} : slices[t] = "finding" THEN proof ELSE 0
    /\ failed' = TRUE /\ phase' = 3
    /\ UNCHANGED <<scenario, sources, baseline, remaining, fullSeen, push,
                   pending, pullOnly, settled, verdict, decisionFresh>>
Retire(s) ==
    /\ scenario = "round" /\ phase = 2
    /\ sources' = sources \ {s}
    /\ unionStamp' = IF Mutant = "renewRetire" THEN 2 ELSE
                       IF Mutant = "dropRetireStamp" /\ slices[s] = "finding" THEN 0 ELSE unionStamp
    /\ phase' = 3
    /\ UNCHANGED <<scenario, slices, stamps, proof, baseline, remaining,
                   fullSeen, failed, push, pending, pullOnly, settled, verdict, decisionFresh>>
Keep ==
    /\ scenario = "round" /\ phase = 2 /\ phase' = 3
    /\ UNCHANGED <<scenario, sources, slices, stamps, unionStamp, proof, baseline,
                   remaining, fullSeen, failed, push, pending, pullOnly, settled, verdict, decisionFresh>>
Drain ==
    /\ scenario = "round" /\ phase = 3 /\ pending
    /\ pending' = FALSE
    /\ push' \in {"empty", "finding"}
    /\ UNCHANGED <<scenario, phase, sources, slices, stamps, unionStamp, proof,
                   baseline, remaining, fullSeen, failed, pullOnly, settled, verdict, decisionFresh>>
Decide ==
    /\ scenario = "round" /\ phase = 3
    /\ CanAnswer
    /\ PendingAllows
    /\ settled' = TRUE /\ phase' = 4
    /\ verdict' = IF HasFinding \/ (~pullOnly /\ push = "finding") THEN "finding" ELSE "clean"
    /\ decisionFresh' = (ActualFresh \/ (~pullOnly /\ push = "finding"))
    /\ UNCHANGED <<scenario, sources, slices, stamps, unionStamp, proof,
                   baseline, remaining, fullSeen, failed, push, pending, pullOnly>>
(* An edit invalidates array identities and answer stamps together. *)
Edit ==
    /\ scenario = "round" /\ phase = 3
    /\ slices' = [s \in S |-> "missing"] /\ stamps' = [s \in S |-> 0]
    /\ unionStamp' = 0 /\ proof' = 0 /\ phase' = 4
    /\ UNCHANGED <<scenario, sources, baseline, remaining, fullSeen, failed,
                   push, pending, pullOnly, settled, verdict, decisionFresh>>

Wire == <<"refresh", "stale", "replacement", "receipt", "arm", "store", "quiet">>
Schedule ==
    /\ scenario = "schedule" /\ phase < Len(Wire) /\ ~settled
    /\ phase' = phase + 1
    /\ LET event == Wire[phase']
       IN /\ slices' = IF event = "refresh" THEN [s \in S |-> "missing"] ELSE
                           IF event = "replacement" THEN [s \in S |-> "empty"] ELSE slices
          /\ stamps' = IF event = "refresh" THEN [s \in S |-> 0] ELSE stamps
          /\ unionStamp' = IF event = "refresh" THEN 0 ELSE IF event = "replacement" THEN 2 ELSE unionStamp
          /\ proof' = IF event = "refresh" THEN 0 ELSE IF event = "replacement" THEN 2 ELSE proof
          /\ pending' = IF event = "receipt" THEN TRUE ELSE IF event = "store" THEN FALSE ELSE pending
          /\ push' = IF event = "store" THEN "finding" ELSE push
          /\ settled' = (event \in {"arm", "quiet"} /\ CanAnswer /\ PendingAllows)
    /\ verdict' = IF ~settled' THEN "none" ELSE IF push = "finding" THEN "finding" ELSE "clean"
    /\ decisionFresh' = (settled' /\ ActualFresh)
    /\ UNCHANGED <<scenario, sources, baseline, remaining, fullSeen, failed, pullOnly>>
Next == Begin \/ (\E s \in S, k \in {"full", "unchanged", "failed"}, v \in {"empty", "finding"} : Reply(s,k,v))
        \/ (\E s \in S : LaterPartial(s)) \/ Retire("semantic") \/ Keep
        \/ Drain \/ Decide \/ Edit \/ Schedule
Spec == Init /\ [][Next]_vars
TypeOK ==
    /\ phase \in 0..Len(Wire) /\ sources \subseteq S /\ "bare" \in sources
    /\ slices \in [S -> Values]
    /\ stamps \in [S -> 0..2] /\ unionStamp \in 0..2 /\ proof \in 0..2
    /\ baseline = 1 /\ remaining \subseteq S /\ fullSeen \in BOOLEAN
    /\ failed \in BOOLEAN /\ pending \in BOOLEAN /\ pullOnly \in BOOLEAN
    /\ settled \in BOOLEAN /\ decisionFresh \in BOOLEAN
NoPendingClean == settled /\ verdict = "clean" => ~pending
FreshDecision == settled => decisionFresh
NoDroppedAnswer == scenario = "round" /\ phase = 3 /\ proof > baseline /\ Complete => PullReady
EditInvalidates == scenario = "round" /\ phase = 4 /\ ~settled => unionStamp = 0 /\ ~FreshSlice
ReplacementNeverSettles ==
    scenario = "round" /\ sources = S => ~(settled /\ pullOnly /\ verdict = "clean")
ScheduleNeverFinds ==
    scenario = "schedule" => ~(settled /\ verdict = "finding" /\ push = "finding")
=============================================================================
