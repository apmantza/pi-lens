------------------------- MODULE BurstOutOfOrder -------------------------
(***************************************************************************)
(* #6230: an out-of-order version-less burst of two content sends, the     *)
(* ambiguous send-ledger mark, and the one delivery-time Recover send.     *)
(*                                                                         *)
(* Mutant selects the as-built rule or a removed guard:                    *)
(*  "outOfOrder"       -- pre-mark arrival pairing; the old content's      *)
(*                         publish pairs to the latest send (the retained  *)
(*                         in-order residual class).                       *)
(*  "outOfOrderRecover"-- the #6230 rule: the burst is marked ambiguous,   *)
(*                         settles no wait, and Recover sends the latest   *)
(*                         content once debt reaches zero and clears the   *)
(*                         mark.                                           *)
(*  "recoverWhileOwed" -- Recover allowed while a receipt is still owed.  *)
(*  "recoverNoClear"   -- Recover sends but leaves the ambiguous mark set. *)
(***************************************************************************)
EXTENDS Integers

CONSTANTS Mutant

NONE == -1

VARIABLES
    sentC,          \* send ordinal (content 0 send = 1; touch content 1 = 2)
    answered,       \* receipts credited to sends
    ambig,          \* declared out-of-order burst mark
    srvPhase,       \* server publishes in reversed order: 0=P1, 1=P0, 2=P3
    cache,          \* [has, cv, ne, un]
    w,              \* wait: "idle" | "listen" | "resolved" | "read"
    how,            \* "none" | "settled" | "timeout"
    result,         \* cache entry the touch read
    recovered,      \* the one recovery send has fired
    recoveryBad     \* Recover fired while an older send was still owed

vars == <<sentC, answered, ambig, srvPhase, cache, w, how, result,
          recovered, recoveryBad>>

Marked == Mutant \in {"outOfOrderRecover", "recoverWhileOwed", "recoverNoClear"}
RecoverMode == Mutant \in {"outOfOrderRecover", "recoverWhileOwed", "recoverNoClear"}
Empty == [has |-> FALSE, cv |-> NONE, ne |-> FALSE, un |-> FALSE]

Init ==
    /\ sentC = 1
    /\ answered = 0
    /\ ambig = FALSE
    /\ srvPhase = 0
    /\ cache = Empty
    /\ w = "idle"
    /\ how = "none"
    /\ result = Empty
    /\ recovered = FALSE
    /\ recoveryBad = FALSE

\* The touch sends content 1 while content 0's send is still owed.
TouchSend ==
    /\ sentC = 1
    /\ sentC' = 2
    /\ ambig' = Marked
    /\ UNCHANGED <<answered, srvPhase, cache, w, how, result, recovered, recoveryBad>>

WaitStart ==
    /\ w = "idle"
    /\ sentC >= 2
    /\ w' = "listen"
    /\ UNCHANGED <<sentC, answered, ambig, srvPhase, cache, how, result,
                   recovered, recoveryBad>>

\* Server publishes content 1, then content 0 (the reversed burst), then
\* content 1 again once the recovery send has gone out.
ServerPublish ==
    /\ srvPhase < 3
    /\ sentC >= 2
    /\ \E ne \in BOOLEAN :
         \E cv \in (IF srvPhase = 0 THEN {1}
                    ELSE IF srvPhase = 1 THEN {0}
                    ELSE {1}) :
            LET sentNext == sentC
                ansNext == IF answered < sentNext THEN answered + 1 ELSE answered
                un == Marked /\ ambig
            IN /\ srvPhase' = srvPhase + 1
               /\ answered' = ansNext
               /\ cache' = [has |-> TRUE, cv |-> cv, ne |-> ne, un |-> un]
               /\ UNCHANGED <<sentC, ambig, w, how, result, recovered, recoveryBad>>

WaitSettle ==
    /\ w = "listen"
    /\ cache.has
    /\ ~cache.un
    /\ w' = "resolved"
    /\ how' = "settled"
    /\ UNCHANGED <<sentC, answered, ambig, srvPhase, cache, result,
                   recovered, recoveryBad>>

WaitTimeout ==
    /\ w = "listen"
    /\ w' = "resolved"
    /\ how' = "timeout"
    /\ UNCHANGED <<sentC, answered, ambig, srvPhase, cache, result,
                   recovered, recoveryBad>>

Read ==
    /\ w = "resolved"
    /\ w' = "read"
    /\ result' = cache
    /\ UNCHANGED <<sentC, answered, ambig, srvPhase, cache, how,
                   recovered, recoveryBad>>

\* The one fresh send of the latest content after the ambiguous burst's
\* answer debt reaches zero. Vacuously disabled when not in RecoverMode.
\* "recoverWhileOwed" drops the debt-zero guard; "recoverNoClear" drops the
\* mark clear.
Recover ==
    /\ RecoverMode
    /\ ~recovered
    /\ ambig
    /\ (sentC - answered = 0 \/ Mutant = "recoverWhileOwed")
    /\ recovered' = TRUE
    /\ sentC' = sentC + 1
    /\ ambig' = (Mutant = "recoverNoClear")
    /\ recoveryBad' = ((sentC - answered) # 0)
    /\ UNCHANGED <<answered, srvPhase, cache, w, how, result>>

Next == TouchSend \/ WaitStart \/ ServerPublish \/ WaitSettle \/ WaitTimeout
        \/ Read \/ Recover

Spec == Init /\ [][Next]_vars

FreshClean == (w = "read" /\ how = "settled" /\ result.has /\ ~result.ne)
                  => result.cv >= 1

FreshFinding == (w = "read" /\ how = "settled" /\ result.has /\ result.ne)
                  => result.cv >= 1

RecoveryOnlyAtDebtZero == ~recoveryBad

RecoveryClearsAmbiguous == recovered => ~ambig

=============================================================================
