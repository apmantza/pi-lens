--------------------------- MODULE QuitExitBudget ---------------------------
\* #6081: the drain and synchronous exit listener share one quit deadline.
\* Two ticks stand for the 500ms contract; an old exit gets two more ticks.
EXTENDS Naturals
CONSTANTS SharedDeadline, DeferChildRemoval
VARIABLES phase, elapsed, exitAt, own, peer, entry, recorded, late
vars == <<phase, elapsed, exitAt, own, peer, entry, recorded, late>>
Budget == 2
\* Older builds retain their own listeners; mixed builds are outside this model.
Limit == IF SharedDeadline THEN Budget ELSE exitAt + Budget
Init == /\ phase = "drain" /\ elapsed = 0 /\ exitAt = 0
        /\ own = TRUE /\ peer = FALSE /\ entry = TRUE /\ recorded = FALSE /\ late = FALSE
\* Heartbeat completion releases its lock; the peer may then acquire it.
LandOwn == /\ phase = "drain" /\ own /\ own' = FALSE
           /\ UNCHANGED <<phase, elapsed, exitAt, peer, entry, recorded, late>>
PeerTake == /\ ~own /\ ~peer /\ peer' = TRUE
            /\ UNCHANGED <<phase, elapsed, exitAt, own, entry, recorded, late>>
PeerRelease == /\ peer /\ peer' = FALSE
               /\ UNCHANGED <<phase, elapsed, exitAt, own, entry, recorded, late>>
\* A confirmed child allows the async removal; a held one leaves it to exit.
DrainDone == /\ phase = "drain" /\ ~own /\ ~peer
             /\ phase' = "exit" /\ exitAt' = elapsed
             /\ entry' \in BOOLEAN
             /\ UNCHANGED <<elapsed, own, peer, recorded, late>>
DrainTimeout == /\ phase = "drain" /\ elapsed = Budget
                /\ phase' = "exit" /\ exitAt' = elapsed
                /\ UNCHANGED <<elapsed, own, peer, entry, recorded, late>>
Tick == /\ (phase = "drain" \/ (~own /\ peer))
        /\ elapsed < (IF phase = "drain" THEN Budget ELSE Limit)
        /\ elapsed' = elapsed + 1
        /\ UNCHANGED <<phase, exitAt, own, peer, entry, recorded, late>>
\* The synchronous listener cannot wait for this process's own async hold.
Exit == /\ phase = "exit"
        /\ (own \/ ~peer \/ elapsed >= Limit)
        /\ phase' = "done"
        /\ entry' = IF elapsed >= Limit \/ own THEN entry ELSE FALSE
        /\ recorded' = (entry' /\ elapsed >= Limit)
        /\ UNCHANGED <<elapsed, exitAt, own, peer, late>>
\* A child exits after the join: whole-host removal owns its evidence on quit.
LateChild == /\ phase = "exit" /\ ~late
             /\ late' = TRUE /\ own' = IF DeferChildRemoval THEN own ELSE TRUE
             /\ UNCHANGED <<phase, elapsed, exitAt, peer, entry, recorded>>
Next == /\ phase # "done"
        /\ (LandOwn \/ PeerTake \/ PeerRelease \/ DrainDone \/ DrainTimeout \/ Tick \/ LateChild \/ Exit)
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"drain", "exit", "done"}
          /\ elapsed \in 0..(2*Budget) /\ exitAt \in 0..Budget
          /\ own \in BOOLEAN /\ peer \in BOOLEAN
          /\ entry \in BOOLEAN /\ recorded \in BOOLEAN /\ late \in BOOLEAN
QuitBound == phase = "done" => elapsed <= Budget
CleanQuit == (phase = "done" /\ elapsed < Budget) => ~entry
ExpiryRecorded == (phase = "done" /\ entry /\ elapsed >= Limit) => recorded
=============================================================================
