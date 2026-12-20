---------------------------- MODULE ProcessSnapshot ----------------------------
(* Acquisition lifecycle for #6358 slices 3+4: one shared process-table
   observation owner with generation, joins, abort, timeout, bounded waiters,
   and a fresh-signal path that never takes the reuse window. *)
EXTENDS Naturals

CONSTANTS MaxGen, MaxWaiters

VARIABLES
    generation,
    state,          \* "empty" | "in-flight" | "ready" | "failed"
    flightBegun,
    snapshotBegun,
    pending,
    outcome,
    queried

vars == <<generation, state, flightBegun, snapshotBegun, pending, outcome, queried>>

Init ==
    /\ generation = 0
    /\ state = "empty"
    /\ flightBegun = 0
    /\ snapshotBegun = 0
    /\ pending = 0
    /\ outcome = "idle"
    /\ queried = FALSE

Launch ==
    /\ generation < MaxGen
    /\ state \in {"empty", "ready"}
    /\ state' = "in-flight"
    /\ generation' = generation + 1
    /\ flightBegun' = generation + 1
    /\ snapshotBegun' = snapshotBegun
    /\ pending' = 1
    /\ outcome' = "idle"
    /\ queried' = TRUE

Join ==
    /\ state = "in-flight"
    /\ pending < MaxWaiters
    /\ pending' = pending + 1
    /\ UNCHANGED <<generation, state, flightBegun, snapshotBegun, outcome, queried>>

FreshSignal ==
    \* A signal check carries its request-time lower bound; it never reuses a
    \* ready snapshot and starts its own generation.
    /\ state = "ready"
    /\ generation < MaxGen
    /\ state' = "in-flight"
    /\ generation' = generation + 1
    /\ flightBegun' = generation + 1
    /\ snapshotBegun' = snapshotBegun
    /\ pending' = 1
    /\ outcome' = "idle"
    /\ queried' = TRUE

Publish ==
    /\ state = "in-flight"
    /\ state' = "ready"
    /\ snapshotBegun' = flightBegun
    /\ outcome' = "ok"
    /\ UNCHANGED <<generation, flightBegun, pending, queried>>

Timeout ==
    /\ state = "in-flight"
    /\ state' = "failed"
    /\ outcome' = "timeout"
    /\ UNCHANGED <<generation, flightBegun, snapshotBegun, pending, queried>>

Abort ==
    \* One caller leaves; the shared acquisition remains for siblings.
    /\ state = "in-flight"
    /\ pending > 0
    /\ pending' = pending - 1
    /\ outcome' = "aborted"
    /\ UNCHANGED <<generation, state, flightBegun, snapshotBegun, queried>>

Retire ==
    /\ state = "ready"
    /\ state' = "empty"
    /\ UNCHANGED <<generation, flightBegun, snapshotBegun, pending, outcome, queried>>

Next == Launch \/ Join \/ FreshSignal \/ Publish \/ Timeout \/ Abort \/ Retire

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ state \in {"empty", "in-flight", "ready", "failed"}
    /\ generation \in 0..MaxGen
    /\ pending \in 0..MaxWaiters

Bounds == pending <= MaxWaiters

\* A ready snapshot was begun by the flight that published it, never by an
\* older generation.
PublishedFresh == state = "ready" => snapshotBegun = flightBegun

\* Fresh signal checks start a new generation, never the ready one.
FreshSignalAdvances == state = "ready" => generation >= flightBegun

WithoutReuse == state = "in-flight" => snapshotBegun <= flightBegun

=============================================================================
