------------------------- MODULE TurnEndDelivery -------------------------
EXTENDS Naturals
\* #5999 S1 (PR #6075 r2): one turn-end message has two copies, the project
\* record (`turn-end-findings`) and its addressee's slot
\* (`clients/turn-end-deliveries.ts`), and staging or taking it is two writes.
\* The slot write needs a lock another process can hold past the bounded wait,
\* and the process can die between the two.
\*
\* One addressee P is followed. Another session only ever replaces the record
\* (`OtherStage`); it never writes P's slot.
\*
\* KeepFailed: a slot write that fails holds in P's process, over the file,
\*   until its next write (TRUE, as-built: `unwrittenSlots`). FALSE is the
\*   first round of #6075: a take the record backs ignored the failure, one
\*   the slot alone backs was refused, a stage was dropped.
\* SlotFirst: a turn end writes the slot before the record (TRUE, as-built).
\* NewestWins: a reader takes the slot's copy when it is newer than the
\*   record's (TRUE, as-built). FALSE always takes the record's.
CONSTANTS KeepFailed, SlotFirst, NewestWins

\* Two messages reach every order of an older and a newer copy.
MaxMsg == 2

\* A copy is message m, rewritten (v = 1) by the commit gate or not. The pair
\* orders as the write times do: the gate rewrites a record after its turn end.
None == [m |-> 0, v |-> 0]
Copies == [m : 0..MaxMsg, v : 0..1]
Newer(a, b) == a.m > b.m \/ (a.m = b.m /\ a.v > b.v)

VARIABLES
    rec,     \* the record's copy, None when absent, consumed or another's
    slot,    \* the slot's copy in the file
    held,    \* P's failed slot write: [on, over (the file's copy then), val]
    locked,  \* another process holds the store's lock
    step,    \* the write P's process still owes: [k, m, told, backed]
    staged,  \* the last message P's turn ends staged
    owed,    \* the staged message no request took yet; a newer one replaces it
    got,     \* per message, its deliveries to this life of P's process
    crashed, \* P's process died once
    forgot   \* the message owed then that only its memory held, or 0
vars == <<rec, slot, held, locked, step, staged, owed, got, crashed, forgot>>

NotHeld == [on |-> FALSE, over |-> None, val |-> None]
Idle == [k |-> "idle", m |-> 0, told |-> FALSE, backed |-> FALSE]

Init ==
    /\ rec = None /\ slot = None /\ held = NotHeld
    /\ locked = FALSE /\ step = Idle
    /\ staged = 0 /\ owed = 0
    /\ got = [m \in 1..MaxMsg |-> 0]
    /\ crashed = FALSE /\ forgot = 0

\* `currentSlots`: the file's slot, with P's own failed write over it.
Slot == IF held.on /\ slot \in {held.over, None} THEN held.val ELSE slot

\* `waitingTurnEnd`.
Waiting ==
    IF rec = None THEN Slot
    ELSE IF NewestWins /\ Newer(Slot, rec) THEN Slot
    ELSE rec

\* `updateDeliverySlot`.
WriteSlot(val) ==
    IF ~locked THEN slot' = val /\ held' = NotHeld
    ELSE /\ slot' = slot
         /\ held' = IF KeepFailed
                    THEN [on |-> TRUE, over |-> slot, val |-> val] ELSE held

\* A turn end of P stages its next message: the first of its two writes.
Stage ==
    /\ step = Idle /\ staged < MaxMsg
    /\ LET m == staged + 1
           copy == [m |-> m, v |-> 0] IN
       /\ staged' = m /\ owed' = m
       /\ step' = [Idle EXCEPT !.k = "stage", !.m = m]
       /\ IF SlotFirst THEN WriteSlot(copy) /\ rec' = rec
                       ELSE rec' = copy /\ UNCHANGED <<slot, held>>
    /\ UNCHANGED <<locked, got, crashed, forgot>>

StageEnd ==
    /\ step.k = "stage"
    /\ LET copy == [m |-> step.m, v |-> 0] IN
       IF SlotFirst THEN rec' = copy /\ UNCHANGED <<slot, held>>
                    ELSE WriteSlot(copy) /\ rec' = rec
    /\ step' = Idle
    /\ UNCHANGED <<locked, staged, owed, got, crashed, forgot>>

Deliver(m) ==
    /\ got' = [got EXCEPT ![m] = @ + 1]
    /\ owed' = IF owed = m THEN 0 ELSE owed

\* P takes the waiting message and settles the record. `told`: the MCP Stop
\* hook has delivered it before its acknowledge settles anything; a pi request
\* delivers it once both copies are settled.
Take(told) ==
    /\ step = Idle /\ Waiting # None
    /\ step' = [k |-> "take", m |-> Waiting.m, told |-> told,
                backed |-> rec # None]
    /\ rec' = None
    /\ IF told THEN Deliver(Waiting.m) ELSE UNCHANGED <<got, owed>>
    /\ UNCHANGED <<slot, held, locked, staged, crashed, forgot>>

TakeEnd ==
    /\ step.k = "take"
    /\ WriteSlot(None)
    /\ step' = Idle
    /\ IF ~step.told /\ (KeepFailed \/ ~locked \/ step.backed)
          THEN Deliver(step.m) ELSE UNCHANGED <<got, owed>>
    /\ UNCHANGED <<rec, locked, staged, crashed, forgot>>

\* A commit-gate write rewrites the unread record as its owner's blockers.
GateRewrite ==
    /\ rec # None /\ rec.v = 0 /\ step = Idle
    /\ rec' = [rec EXCEPT !.v = 1]
    /\ UNCHANGED <<slot, held, locked, step, staged, owed, got, crashed, forgot>>

OtherStage ==
    /\ rec # None /\ rec' = None
    /\ UNCHANGED <<slot, held, locked, step, staged, owed, got, crashed, forgot>>

Lock ==
    /\ locked' = ~locked
    /\ UNCHANGED <<rec, slot, held, step, staged, owed, got, crashed, forgot>>

\* P's process dies and its session resumes in another. What only its memory
\* held is gone: a message staged under a held lock is left to the record, the
\* one copy every release before #5999 S1 had. It is still owed; `forgot` names
\* it, so `NoLoss` excuses that one message and `NoLossEver` does not.
Crash ==
    /\ ~crashed /\ crashed' = TRUE
    /\ forgot' = IF held.on /\ held.val.m = owed THEN owed ELSE 0
    /\ held' = NotHeld /\ step' = Idle
    /\ got' = [m \in 1..MaxMsg |-> 0]
    /\ UNCHANGED <<rec, slot, locked, staged, owed>>

Next ==
    \/ Stage \/ StageEnd
    \/ \E told \in BOOLEAN : Take(told)
    \/ TakeEnd \/ GateRewrite \/ OtherStage \/ Lock \/ Crash

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ rec \in Copies /\ slot \in Copies
    /\ held \in [on : BOOLEAN, over : Copies, val : Copies]
    /\ step.k \in {"idle", "stage", "take"}
    /\ owed \in 0..MaxMsg /\ forgot \in 0..MaxMsg

\* One life of P's process delivers no message twice.
NoReplay == \A m \in 1..MaxMsg : got[m] <= 1

\* A staged message no request took is what the next request finds, unless
\* P's process died with the only copy of its slot write (`forgot`).
NoLoss == (step = Idle /\ owed \notin {0, forgot}) => Waiting.m = owed

\* The same with no exception: the as-built code does not hold it
\* (`Open6075CrashForgets`).
NoLossEver == (step = Idle /\ owed # 0) => Waiting.m = owed

=============================================================================
