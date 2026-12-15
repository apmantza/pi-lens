--------------------------- MODULE SilenceVerdict ---------------------------
(***************************************************************************)
(* #6055: when a silent-on-clean server's silence may read clean.          *)
(*                                                                         *)
(* One open document, edited up to MaxEdits times; each edit makes it      *)
(* clean or dirty (ghost `dirty`, the server's true set for the content).  *)
(*                                                                         *)
(* Actors:                                                                 *)
(*   - the touch (LSPService.touchFile): an edit sends the content and     *)
(*     waits. `held` is whether the client was running before the touch   *)
(*     (`clientsInheritedByTouch`), or — #6161 — the touch joined a spawn  *)
(*     an earlier touch started on a row with a measured quiet window;     *)
(*     a touch on a stopped client starts it,                              *)
(*     and the new client's push-finding record starts empty;              *)
(*   - the server: analyzes the content it holds (`seen`). With            *)
(*     `PublishesChanges` it publishes exactly when its set differs from   *)
(*     the set it last published (`lastPub`), the measured marksman and    *)
(*     lua-language-server policy; without it, it may skip a publish (the  *)
(*     kotlin shape before #6046). A cold server may analyze after the     *)
(*     window (its handshake comes first); with `Late` a warm one may too  *)
(*     (machine load);                                                     *)
(*   - the client's record (`hasUnwithdrawnPushFindings`): a receipt sets  *)
(*     it to whether the set was non-empty, and it dies with the client;   *)
(*   - SilenceSettle: the wait lapses with no publish for this touch, and  *)
(*     the clean-confirm gate decides (`judgeSilence`). Tier and liveness  *)
(*     are fixed TRUE here: the server is marked and answers its probe.    *)
(*                                                                         *)
(* Mutant: "none" is the shipped guard, a held client and no unwithdrawn   *)
(* finding. "noUnwithdrawn" keeps the held check and drops the record      *)
(* check, the sibling patch that left F2 open. The #799 and #814 gates     *)
(* before #6055 had neither check, so their guard is the same TRUE as      *)
(* "expiredExclusion", the #5306 exclusion that read the lapse clean with  *)
(* no gate at all (F1). "noHeld" is a gate that trusts a client the touch  *)
(* started.                                                                *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS PublishesChanges, Late, MaxEdits, Mutant

ASSUME Mutant \in {"none", "noUnwithdrawn", "expiredExclusion", "noHeld"}

VARIABLES edits, dirty, up, held, seen, lastPub, unwithdrawn, phase,
          answered, verdict

vars == <<edits, dirty, up, held, seen, lastPub, unwithdrawn, phase,
          answered, verdict>>

Init ==
    /\ edits = 0
    /\ dirty = FALSE
    /\ up = FALSE
    /\ held = FALSE
    /\ seen = TRUE
    /\ lastPub = FALSE
    /\ unwithdrawn = FALSE
    /\ phase = "idle"
    /\ answered = FALSE
    /\ verdict = "none"

\* An edit sends new content and starts the touch's wait. A stopped client
\* is started by this touch, with an empty record and a fresh server.
Edit(d) ==
    /\ phase \in {"idle", "done"}
    /\ edits < MaxEdits
    /\ edits' = edits + 1
    /\ dirty' = d
    /\ held' = up
    /\ up' = TRUE
    /\ seen' = FALSE
    /\ lastPub' = IF up THEN lastPub ELSE FALSE
    /\ unwithdrawn' = IF up THEN unwithdrawn ELSE FALSE
    /\ phase' = "waiting"
    /\ answered' = FALSE
    /\ verdict' = "none"

\* The server analyzes the content it holds and publishes when its set
\* changed. A receipt during the wait answers the touch; a later one only
\* updates the record.
Analyze ==
    /\ up
    /\ ~seen
    /\ seen' = TRUE
    /\ \/ /\ dirty /= lastPub
          /\ lastPub' = dirty
          /\ unwithdrawn' = dirty
          /\ answered' = (phase = "waiting" \/ answered)
       \/ /\ dirty = lastPub \/ ~PublishesChanges
          /\ UNCHANGED <<lastPub, unwithdrawn, answered>>
    /\ UNCHANGED <<edits, dirty, up, held, phase, verdict>>

\* The touch read the publish it got: the server's set for this content.
Answer ==
    /\ phase = "waiting"
    /\ answered
    /\ phase' = "done"
    /\ verdict' = IF lastPub THEN "findings" ELSE "clean"
    /\ UNCHANGED <<edits, dirty, up, held, seen, lastPub, unwithdrawn,
                   answered>>

Guard ==
    CASE Mutant = "expiredExclusion" -> TRUE
      [] Mutant = "noUnwithdrawn" -> held
      [] Mutant = "noHeld" -> ~unwithdrawn
      [] OTHER -> held /\ ~unwithdrawn

\* The wait lapsed with no publish for this touch. A warm server has
\* analyzed by then unless `Late`; a cold one may still be in its handshake.
SilenceSettle ==
    /\ phase = "waiting"
    /\ ~answered
    /\ seen \/ Late \/ ~held
    /\ phase' = "done"
    /\ verdict' = IF Guard THEN "clean" ELSE "unanswered"
    /\ UNCHANGED <<edits, dirty, up, held, seen, lastPub, unwithdrawn,
                   answered>>

\* Crash, eviction or respawn between touches: the record dies with the client.
Restart ==
    /\ up
    /\ phase \in {"idle", "done"}
    /\ up' = FALSE
    /\ UNCHANGED <<edits, dirty, held, seen, lastPub, unwithdrawn, phase,
                   answered, verdict>>

Next ==
    \/ \E d \in BOOLEAN : Edit(d)
    \/ Analyze
    \/ Answer
    \/ SilenceSettle
    \/ Restart

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ edits \in 0..MaxEdits
    /\ dirty \in BOOLEAN
    /\ up \in BOOLEAN
    /\ held \in BOOLEAN
    /\ seen \in BOOLEAN
    /\ lastPub \in BOOLEAN
    /\ unwithdrawn \in BOOLEAN
    /\ phase \in {"idle", "waiting", "done"}
    /\ answered \in BOOLEAN
    /\ verdict \in {"none", "clean", "findings", "unanswered"}

\* A clean verdict is only ever given for content whose true set is empty.
NoSilentFalseClean == verdict = "clean" => ~dirty

\* Witness, expected VIOLATED (#6061 r2): silence reads clean somewhere, so a
\* guard that refuses every silence (Guard == FALSE) fails the check. A clean
\* verdict with no publish for the touch came from SilenceSettle.
SilenceNeverClean == verdict = "clean" => answered

=============================================================================
