---------------------------- MODULE ProcessSnapshot ----------------------------
(* As-built #6358 scheduler. Exclusion abstracts the shape compatibility key;
   logical generations abstract request/acquisition timestamps. Fresh callers
   arriving after launch require the NEXT generation. Expire abstracts 250 ms.
   Failures are not cached/suppressed by the implementation. `fits` abstracts
   the caller's ABSOLUTE deadline against the flight's: a caller joins a
   running flight only when its deadline fits (else it queues, #6405 F10).
   Teardown abstracts the scanner deadline's kill+verify transition: once it
   starts, only the teardown verdict settles the acquisition, so the flight
   is held (not cleared for a second acquisition) until the verdict lands
   (#6405 B10); caller deadlines independently detach callers. `fit`
   records the actual `fits` input of a joined caller (#6405 B12), and
   `teardownPending` tracks the awaited verdict independently of
   `active`/`tearing` (#6405 B13): Teardown arms it, only Settle("timeout") —
   the verdict — clears it, and `PendingHoldsFlight` holds the flight until
   then. *)
EXTENDS Naturals, FiniteSets
CONSTANTS MaxGen, MaxWaiters
Callers == 1..MaxWaiters
VARIABLES generation, active, pending, waiters, lower, exclusion,
          flightBegun, flightShape, snapshotBegun, snapshotShape, reusable,
          outcome, queried, answerCovered, tearing, fit, teardownPending
vars == <<generation, active, pending, waiters, lower, exclusion,
          flightBegun, flightShape, snapshotBegun, snapshotShape, reusable,
          outcome, queried, answerCovered, tearing, fit, teardownPending>>

Init == /\ generation = 0 /\ active = FALSE /\ pending = {} /\ waiters = {}
        /\ lower = [c \in Callers |-> 0]
        /\ exclusion = [c \in Callers |-> FALSE]
        /\ fit = [c \in Callers |-> FALSE]
        /\ flightBegun = 0 /\ flightShape = FALSE
        /\ snapshotBegun = 0 /\ snapshotShape = FALSE /\ reusable = FALSE
        /\ tearing = FALSE /\ teardownPending = FALSE
        /\ outcome = "idle" /\ queried = FALSE /\ answerCovered = TRUE

Request(c, fresh, shape, fits) ==
    /\ c \notin pending \cup waiters
    /\ lower' = [lower EXCEPT ![c] = IF fresh THEN generation + 1 ELSE 0]
    /\ exclusion' = [exclusion EXCEPT ![c] = shape]
    /\ IF active /\ ~fresh /\ shape = flightShape /\ fits
       THEN /\ waiters' = waiters \cup {c} /\ fit' = [fit EXCEPT ![c] = fits]
            /\ UNCHANGED pending
       ELSE /\ pending' = pending \cup {c}
            /\ UNCHANGED <<waiters, fit>>
    /\ UNCHANGED <<generation, active, tearing, teardownPending,
                    flightBegun, flightShape, snapshotBegun,
                    snapshotShape, reusable, outcome, queried,
                    answerCovered>>

Launch(c) ==
    /\ ~active /\ c \in pending /\ generation < MaxGen
    /\ generation' = generation + 1 /\ active' = TRUE
    /\ flightBegun' = generation + 1 /\ flightShape' = exclusion[c]
    /\ waiters' = {w \in pending : exclusion[w] = exclusion[c]}
    /\ pending' = pending \ waiters'
    /\ fit' = [x \in Callers |-> IF x \in waiters' THEN TRUE ELSE fit[x]]
    /\ tearing' = FALSE /\ teardownPending' = teardownPending
    /\ outcome' = "running" /\ queried' = TRUE
    /\ UNCHANGED <<lower, exclusion, snapshotBegun, snapshotShape, reusable,
                    answerCovered>>

Reuse(fresh, shape) ==
    /\ reusable /\ ~fresh /\ shape = snapshotShape
    /\ outcome' = "reused" /\ queried' = FALSE
    /\ answerCovered' = (~fresh /\ shape = snapshotShape)
    /\ UNCHANGED <<generation, active, pending, waiters, lower, exclusion,
                    flightBegun, flightShape, snapshotBegun, snapshotShape,
                    reusable, tearing, fit, teardownPending>>

Detach(c, reason) ==
    /\ c \in pending \cup waiters
    /\ pending' = pending \ {c} /\ waiters' = waiters \ {c}
    /\ IF c \in pending /\ pending' = {} THEN
          /\ outcome' = reason /\ queried' = FALSE
       ELSE UNCHANGED <<outcome, queried>>
    /\ UNCHANGED <<generation, active, tearing, teardownPending, lower,
                    exclusion, fit, flightBegun, flightShape,
                    snapshotBegun, snapshotShape, reusable,
                    answerCovered>>

(* The scanner deadline fired: the kill+verify transition starts. The
   flight stays active and holds its waiters; only Settle("timeout") ends it,
   so a close racing the terminator cannot clear the flight early.
   `teardownPending` is armed here and cleared only by the timeout verdict,
   independently of `active`/`tearing` (Settle clears both), so its
   invariant holds the flight through the whole transition (#6405 B13). *)
Teardown ==
    /\ active /\ ~tearing /\ tearing' = TRUE /\ teardownPending' = TRUE
    /\ UNCHANGED <<generation, active, pending, waiters, lower, exclusion, fit,
                    flightBegun, flightShape, snapshotBegun, snapshotShape,
                    reusable, outcome, queried, answerCovered>>

Settle(result) ==
    /\ active /\ active' = FALSE /\ waiters' = {} /\ tearing' = FALSE
    /\ IF result = "timeout" THEN tearing ELSE ~tearing
    /\ teardownPending' = IF result = "timeout"
                          THEN FALSE ELSE teardownPending
    /\ outcome' = result /\ queried' = TRUE
    /\ answerCovered' = (\A c \in waiters :
                            lower[c] <= flightBegun /\ exclusion[c] = flightShape)
    /\ IF result = "ok" THEN
          /\ snapshotBegun' = flightBegun /\ snapshotShape' = flightShape
          /\ reusable' = TRUE
       ELSE UNCHANGED <<snapshotBegun, snapshotShape, reusable>>
    /\ UNCHANGED <<generation, pending, lower, exclusion, fit, flightBegun,
                    flightShape>>

Expire == /\ reusable /\ reusable' = FALSE
          /\ UNCHANGED <<generation, active, tearing, teardownPending, pending,
                          waiters, lower, exclusion, fit, flightBegun,
                          flightShape, snapshotBegun, snapshotShape, outcome,
                          queried, answerCovered>>

Next == (\E c \in Callers, fresh \in BOOLEAN, shape \in BOOLEAN, fits \in BOOLEAN :
            Request(c,fresh,shape,fits))
        \/ (\E c \in Callers : Launch(c) \/ Detach(c,"aborted") \/ Detach(c,"timeout"))
        \/ Teardown
        \/ (\E fresh \in BOOLEAN, shape \in BOOLEAN : Reuse(fresh,shape))
        \/ Settle("ok") \/ Settle("failed") \/ Settle("timeout") \/ Expire
Spec == Init /\ [][Next]_vars
TypeOK == /\ generation \in 0..MaxGen /\ active \in BOOLEAN
          /\ tearing \in BOOLEAN /\ teardownPending \in BOOLEAN
          /\ pending \subseteq Callers /\ waiters \subseteq Callers
          /\ lower \in [Callers -> 0..(MaxGen+1)]
          /\ exclusion \in [Callers -> BOOLEAN]
          /\ fit \in [Callers -> BOOLEAN]
Bounds == Cardinality(pending \cup waiters) <= MaxWaiters /\ pending \cap waiters = {}
PublishedFresh == reusable => snapshotBegun <= generation
FreshSignalAdvances == \A c \in waiters : lower[c] <= flightBegun
WithoutReuse == answerCovered
SlotRetained == ~active => waiters = {}
TeardownHoldsFlight == tearing => active
PendingHoldsFlight == teardownPending => active
NoUnfitJoin == \A c \in waiters : fit[c]
=============================================================================
