------------------------------ MODULE PullAnswer ------------------------------
(* #6114/#6115. One document, two pull sources, and one replacement round.
   Arrays are identities: a full slice write rebuilds the union (stamp 0),
   while unchanged retains its slice. Only an accepted complete round dates
   the union. Retirement takes a subset of that same answer, without dating it.
   `proof` is a ghost acceptance date, independent of the rebuilt array's stamp.
   The round covers both receipt orders, full/unchanged/failed replies, edit
   and refresh invalidation, old versus during-wait slices, both wait modes,
   push empty/finding/pending, and empty/non-empty source retirement.
   The second scenario is the real wire schedule: refresh 30, stale empty 100,
   replacement empty 30+140=170, hold ends 250, finding receipt 300, old quiet
   timer 400, store 450, new quiet timer 600. Time values name events, not sleeps.
   Readiness is fixed ready, and no second concurrent document is represented. *)
EXTENDS Naturals, FiniteSets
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
    /\ push \in {"empty", "finding"}
    /\ pending \in (IF scenario = "schedule" THEN {FALSE} ELSE BOOLEAN)
    /\ pullOnly \in (IF scenario = "schedule" THEN {TRUE} ELSE BOOLEAN)
    /\ settled = FALSE
    /\ verdict = "none"
    /\ decisionFresh = FALSE
HasFinding == \E s \in sources : slices[s] = "finding"
FreshSlice == \E s \in sources : slices[s] = "finding" /\ stamps[s] > baseline
Complete == \A s \in sources : slices[s] /= "missing"
PullReady == (unionStamp > baseline /\ Complete) \/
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
          /\ stamps' = IF isFull THEN [stamps EXCEPT ![s] = IF value = "finding" THEN 2 ELSE 0] ELSE stamps
          /\ unionStamp' = IF complete THEN 2 ELSE IF isFull THEN 0 ELSE unionStamp
          /\ proof' = IF complete THEN 2 ELSE IF isFull THEN 0 ELSE proof
          /\ remaining' = nextRemaining
          /\ fullSeen' = (fullSeen \/ isFull)
          /\ failed' = isFailed
          /\ phase' = IF nextRemaining = {} THEN 2 ELSE 1
    /\ UNCHANGED <<scenario, sources, baseline, push, pending, pullOnly,
                   settled, verdict, decisionFresh>>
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

Schedule ==
    /\ scenario = "schedule" /\ phase < 8 /\ ~settled
    /\ phase' = phase + 1
    /\ slices' = IF phase = 0 THEN [s \in S |-> "missing"] ELSE
                    IF phase = 2 THEN [s \in S |-> "empty"] ELSE slices
    /\ stamps' = IF phase = 0 THEN [s \in S |-> 0] ELSE stamps
    /\ unionStamp' = IF phase = 0 THEN 0 ELSE IF phase = 2 THEN 2 ELSE unionStamp
    /\ proof' = IF phase = 0 THEN 0 ELSE IF phase = 2 THEN 2 ELSE proof
    /\ pending' = IF phase = 4 THEN TRUE ELSE IF phase = 6 THEN FALSE ELSE pending
    /\ push' = IF phase = 0 THEN "empty" ELSE IF phase = 6 THEN "finding" ELSE push
    /\ settled' = (phase \in {5, 7} /\ CanAnswer /\ PendingAllows)
    /\ verdict' = IF ~settled' THEN "none" ELSE IF push = "finding" THEN "finding" ELSE "clean"
    /\ decisionFresh' = (settled' /\ ActualFresh)
    /\ UNCHANGED <<scenario, sources, baseline, remaining, fullSeen, failed, pullOnly>>
Next == Begin \/ (\E s \in S, k \in {"full", "unchanged", "failed"}, v \in {"empty", "finding"} : Reply(s,k,v))
        \/ Retire("semantic") \/ Keep \/ Drain \/ Decide \/ Edit \/ Schedule
Spec == Init /\ [][Next]_vars
TypeOK ==
    /\ phase \in 0..8 /\ sources \subseteq S /\ "bare" \in sources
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
