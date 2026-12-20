---------------------------- MODULE ProcessSnapshot ----------------------------
(* As-built #6358 scheduler. Exclusion abstracts the shape compatibility key;
   logical generations abstract request/acquisition timestamps. Fresh callers
   arriving after launch require the NEXT generation. Expire abstracts 250 ms.
   Failures are not cached/suppressed by the implementation. Scanner timeout
   includes collector teardown; caller deadlines independently detach callers. *)
EXTENDS Naturals, FiniteSets
CONSTANTS MaxGen, MaxWaiters
Callers == 1..MaxWaiters
VARIABLES generation, active, pending, waiters, lower, exclusion,
          flightBegun, flightShape, snapshotBegun, snapshotShape, reusable,
          outcome, queried, answerCovered
vars == <<generation, active, pending, waiters, lower, exclusion,
          flightBegun, flightShape, snapshotBegun, snapshotShape, reusable,
          outcome, queried, answerCovered>>

Init == /\ generation = 0 /\ active = FALSE /\ pending = {} /\ waiters = {}
        /\ lower = [c \in Callers |-> 0]
        /\ exclusion = [c \in Callers |-> FALSE]
        /\ flightBegun = 0 /\ flightShape = FALSE
        /\ snapshotBegun = 0 /\ snapshotShape = FALSE /\ reusable = FALSE
        /\ outcome = "idle" /\ queried = FALSE /\ answerCovered = TRUE

Request(c, fresh, shape) ==
    /\ c \notin pending \cup waiters
    /\ lower' = [lower EXCEPT ![c] = IF fresh THEN generation + 1 ELSE 0]
    /\ exclusion' = [exclusion EXCEPT ![c] = shape]
    /\ IF active /\ ~fresh /\ shape = flightShape
       THEN /\ waiters' = waiters \cup {c} /\ UNCHANGED pending
       ELSE /\ pending' = pending \cup {c} /\ UNCHANGED waiters
    /\ UNCHANGED <<generation, active, flightBegun, flightShape, snapshotBegun,
                    snapshotShape, reusable, outcome, queried, answerCovered>>

Launch(c) ==
    /\ ~active /\ c \in pending /\ generation < MaxGen
    /\ generation' = generation + 1 /\ active' = TRUE
    /\ flightBegun' = generation + 1 /\ flightShape' = exclusion[c]
    /\ waiters' = {w \in pending : exclusion[w] = exclusion[c]}
    /\ pending' = pending \ waiters'
    /\ outcome' = "running" /\ queried' = TRUE
    /\ UNCHANGED <<lower, exclusion, snapshotBegun, snapshotShape, reusable,
                    answerCovered>>

Reuse(fresh, shape) ==
    /\ reusable /\ ~fresh /\ shape = snapshotShape
    /\ outcome' = "reused" /\ queried' = FALSE
    /\ answerCovered' = (~fresh /\ shape = snapshotShape)
    /\ UNCHANGED <<generation, active, pending, waiters, lower, exclusion,
                    flightBegun, flightShape, snapshotBegun, snapshotShape, reusable>>

Detach(c, reason) ==
    /\ c \in pending \cup waiters
    /\ pending' = pending \ {c} /\ waiters' = waiters \ {c}
    /\ IF c \in pending /\ pending' = {} THEN
          /\ outcome' = reason /\ queried' = FALSE
       ELSE UNCHANGED <<outcome, queried>>
    /\ UNCHANGED <<generation, active, lower, exclusion, flightBegun,
                    flightShape, snapshotBegun, snapshotShape, reusable, answerCovered>>

Settle(result) ==
    /\ active /\ active' = FALSE /\ waiters' = {}
    /\ outcome' = result /\ queried' = TRUE
    /\ answerCovered' = (\A c \in waiters :
                            lower[c] <= flightBegun /\ exclusion[c] = flightShape)
    /\ IF result = "ok" THEN
          /\ snapshotBegun' = flightBegun /\ snapshotShape' = flightShape
          /\ reusable' = TRUE
       ELSE UNCHANGED <<snapshotBegun, snapshotShape, reusable>>
    /\ UNCHANGED <<generation, pending, lower, exclusion, flightBegun, flightShape>>

Expire == /\ reusable /\ reusable' = FALSE
          /\ UNCHANGED <<generation, active, pending, waiters, lower, exclusion,
                          flightBegun, flightShape, snapshotBegun, snapshotShape,
                          outcome, queried, answerCovered>>

Next == (\E c \in Callers, fresh \in BOOLEAN, shape \in BOOLEAN : Request(c,fresh,shape))
        \/ (\E c \in Callers : Launch(c) \/ Detach(c,"aborted") \/ Detach(c,"timeout"))
        \/ (\E fresh \in BOOLEAN, shape \in BOOLEAN : Reuse(fresh,shape))
        \/ Settle("ok") \/ Settle("failed") \/ Settle("timeout") \/ Expire
Spec == Init /\ [][Next]_vars
TypeOK == /\ generation \in 0..MaxGen /\ active \in BOOLEAN
          /\ pending \subseteq Callers /\ waiters \subseteq Callers
          /\ lower \in [Callers -> 0..(MaxGen+1)]
          /\ exclusion \in [Callers -> BOOLEAN] /\ reusable \in BOOLEAN
Bounds == Cardinality(pending \cup waiters) <= MaxWaiters /\ pending \cap waiters = {}
PublishedFresh == reusable => snapshotBegun <= generation
FreshSignalAdvances == \A c \in waiters : lower[c] <= flightBegun
WithoutReuse == answerCovered
SlotRetained == ~active => waiters = {}
=============================================================================
