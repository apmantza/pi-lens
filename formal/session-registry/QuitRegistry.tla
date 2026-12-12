----------------------------- MODULE QuitRegistry -----------------------------
\* #6081 round 2: one ordinary server kill queues a child-row write after
\* quit has queued its barrier. The final removal must join that write.
\* Time is abstract: Timeout admits expiry of pi-lens's 500 ms bound,
\* not a bound supplied by pi. Replacement is outside this quit-only model.
EXTENDS Naturals, Sequences
CONSTANT QueuedRemoval
VARIABLES tail, lock, pc, child, entry, expired, recorded
vars == <<tail, lock, pc, child, entry, expired, recorded>>
Init == /\ tail = <<"heartbeat", "barrier">> /\ lock = "none"
        /\ pc = "join" /\ child = "waiting" /\ entry = TRUE
        /\ expired = FALSE /\ recorded = FALSE
\* resetLSPService initiates this write after the barrier was queued.
KillWrite == /\ child = "waiting" /\ pc \in {"join", "remove"}
             /\ child' = "queued" /\ tail' = Append(tail, "child")
             /\ UNCHANGED <<lock, pc, entry, expired, recorded>>
Acquire == /\ Len(tail) > 0 /\ Head(tail) # "barrier" /\ lock = "none"
           /\ lock' = Head(tail)
           /\ UNCHANGED <<tail, pc, child, entry, expired, recorded>>
Land == /\ lock # "none"
        /\ tail' = Tail(tail) /\ lock' = "none"
        /\ entry' = IF lock = "final" THEN FALSE ELSE entry
        /\ child' = IF lock = "child" THEN "done" ELSE child
        /\ pc' = IF lock = "final" THEN "done" ELSE pc
        /\ UNCHANGED <<expired, recorded>>
Barrier == /\ Len(tail) > 0 /\ Head(tail) = "barrier" /\ lock = "none"
           /\ tail' = Tail(tail) /\ pc' = "remove"
           /\ UNCHANGED <<lock, child, entry, expired, recorded>>
\* settleOwnedChildRows has joined the kill producer; a queued write may
\* already hold the lock when the barrier continuation gets its turn.
Final == /\ pc = "remove" /\ child # "waiting"
         /\ tail' = IF QueuedRemoval \/ lock # "none"
                      THEN Append(tail, "final") ELSE tail
         /\ entry' = IF ~QueuedRemoval /\ lock = "none" THEN FALSE ELSE entry
         /\ pc' = IF QueuedRemoval THEN "await" ELSE "done"
         /\ UNCHANGED <<lock, child, expired, recorded>>
Timeout == /\ pc # "done"
           /\ pc' = "done" /\ expired' = TRUE /\ recorded' = TRUE
           /\ UNCHANGED <<tail, lock, child, entry>>
Next == /\ pc # "done"
        /\ (KillWrite \/ Acquire \/ Land \/ Barrier \/ Final \/ Timeout)
Spec == Init /\ [][Next]_vars
TypeOK == /\ tail \in Seq({"heartbeat", "barrier", "child", "final"})
          /\ lock \in {"none", "heartbeat", "child", "final"}
          /\ pc \in {"join", "remove", "await", "done"}
          /\ child \in {"waiting", "queued", "done"}
          /\ entry \in BOOLEAN /\ expired \in BOOLEAN /\ recorded \in BOOLEAN
FinalRowGone == (pc = "done" /\ ~expired) => ~entry
ExpiryRecorded == expired => recorded
NoResidue == pc = "done" => ~entry
=============================================================================
