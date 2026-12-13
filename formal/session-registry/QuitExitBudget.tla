--------------------------- MODULE QuitExitBudget ---------------------------
\* #6099: the drain and synchronous exit listener share one quit deadline.
\* Two ticks stand for the 500ms contract; an old exit gets two more ticks.
EXTENDS Naturals
CONSTANT SharedDeadline
VARIABLES phase, elapsed, exitAt, own, peer, entry, recorded
vars == <<phase, elapsed, exitAt, own, peer, entry, recorded>>
Budget == 2
\* Limit abstracts the effective captured-deadline ?? current-deadline value.
\* Late v1 cell replacement cannot refresh a captured quit deadline; reference
\* identity and reverse-order fallback are checked by runtime witnesses.
Limit == IF SharedDeadline THEN Budget ELSE exitAt + Budget
Init == /\ phase = "drain" /\ elapsed = 0 /\ exitAt = 0
        /\ own = TRUE /\ peer = FALSE /\ entry = TRUE /\ recorded = FALSE
\* Heartbeat completion releases its lock; the peer may then acquire it.
LandOwn == /\ phase = "drain" /\ own /\ own' = FALSE
           /\ UNCHANGED <<phase, elapsed, exitAt, peer, entry, recorded>>
PeerTake == /\ ~own /\ ~peer /\ peer' = TRUE
            /\ UNCHANGED <<phase, elapsed, exitAt, own, entry, recorded>>
PeerRelease == /\ peer /\ peer' = FALSE
               /\ UNCHANGED <<phase, elapsed, exitAt, own, entry, recorded>>
\* A confirmed child allows the async removal; a held one leaves it to exit.
DrainDone == /\ phase = "drain" /\ ~own /\ ~peer
             /\ phase' = "exit" /\ exitAt' = elapsed
             /\ entry' \in BOOLEAN
             /\ UNCHANGED <<elapsed, own, peer, recorded>>
DrainTimeout == /\ phase = "drain" /\ elapsed = Budget
                /\ phase' = "exit" /\ exitAt' = elapsed
                /\ UNCHANGED <<elapsed, own, peer, entry, recorded>>
Tick == /\ (phase = "drain" \/ (~own /\ peer))
        /\ elapsed < (IF phase = "drain" THEN Budget ELSE Limit)
        /\ elapsed' = elapsed + 1
        /\ UNCHANGED <<phase, exitAt, own, peer, entry, recorded>>
\* The synchronous listener cannot wait for this process's own async hold.
Exit == /\ phase = "exit"
        /\ (own \/ ~peer \/ elapsed >= Limit)
        /\ phase' = "done"
        /\ entry' = IF elapsed >= Limit \/ own THEN entry ELSE FALSE
        /\ recorded' = (entry' /\ elapsed >= Limit)
        /\ UNCHANGED <<elapsed, exitAt, own, peer>>
Next == /\ phase # "done"
        /\ (LandOwn \/ PeerTake \/ PeerRelease \/ DrainDone \/ DrainTimeout \/ Tick \/ Exit)
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"drain", "exit", "done"}
          /\ elapsed \in 0..(2*Budget) /\ exitAt \in 0..Budget
          /\ own \in BOOLEAN /\ peer \in BOOLEAN
          /\ entry \in BOOLEAN /\ recorded \in BOOLEAN
QuitBound == phase = "done" => elapsed <= Budget
ExpiryRecorded == (phase = "done" /\ entry /\ elapsed >= Limit) => recorded
=============================================================================
