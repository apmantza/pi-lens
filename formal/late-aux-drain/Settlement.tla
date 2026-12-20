----------------------------- MODULE Settlement -----------------------------
EXTENDS Naturals, Sequences
CONSTANT Bound
VARIABLES phase, time, answer, entries, continues, gaps, prefix, live
vars == <<phase, time, answer, entries, continues, gaps, prefix, live>>
Init == /\ phase = "turn" /\ time = 0 /\ answer = "pending"
        /\ entries = <<>> /\ continues = 0 /\ gaps = 0
        /\ prefix = <<"earlier-injection">> /\ live = TRUE
Publish == /\ phase \in {"turn", "settle"} /\ answer = "pending"
           /\ answer' \in {"finding", "clean", "unattributed"}
           /\ UNCHANGED <<phase, time, entries, continues, gaps, prefix, live>>
TurnEnd == /\ phase = "turn" /\ phase' = "settle"
           /\ UNCHANGED <<time, answer, entries, continues, gaps, prefix, live>>
Tick == /\ phase = "settle" /\ time < Bound /\ time' = time + 1
        /\ UNCHANGED <<phase, answer, entries, continues, gaps, prefix, live>>
Abort == /\ phase = "settle" /\ live /\ live' = FALSE
         /\ UNCHANGED <<phase, time, answer, entries, continues, gaps, prefix>>
Drain == /\ phase = "settle" /\ live /\ answer \in {"finding", "clean"}
         /\ entries' = IF answer = "finding" THEN Append(entries, "finding") ELSE entries
         /\ continues' = IF answer = "finding" THEN 1 ELSE 0
         /\ phase' = "done"
         /\ UNCHANGED <<time, answer, gaps, prefix, live>>
BoundReached == /\ phase = "settle" /\ time = Bound /\ live
                /\ answer \in {"pending", "unattributed"}
                /\ gaps' = 1 /\ phase' = "done"
                /\ UNCHANGED <<time, answer, entries, continues, prefix, live>>
Stop == /\ phase = "settle" /\ ~live /\ phase' = "done"
        /\ UNCHANGED <<time, answer, entries, continues, gaps, prefix, live>>
Next == Publish \/ TurnEnd \/ Tick \/ Abort \/ Drain \/ BoundReached \/ Stop
Spec == Init /\ [][Next]_vars
TailOnly == prefix = <<"earlier-injection">>
ContinueWithEntry == continues = Len(entries) /\ continues <= 1
NoUnattributedClean == (phase = "done" /\ live /\ answer = "unattributed") => gaps = 1
NoCancelledGap == ~live => gaps = 0
NoSilentBound == (phase = "done" /\ live /\ answer = "pending") => gaps = 1
=============================================================================
