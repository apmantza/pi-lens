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
\* ReadRule: what `waitingTurnEnd` tells when both copies wait. "both"
\*   (as-built): the slot's copy whole, and what the record has beside it.
\*   "newest": the copy written last (round 5). "record": always the record's.
\* GateEditsSlot: settleGuardRecord edits the waiting slot before rewriting
\*   the record (TRUE). FALSE is round 3's record-only retirement.
\* Host: how P's message reaches the model. "mcp": the Stop hook takes it
\*   (`Take`). "pi" (#5905): a hook drafts it as a session entry, and pi keeps
\*   the entry or drops it without a word (`Hook`, `Answer`).
\* SettleAtBranch: the pi host settles a message once the session branch holds
\*   its entry (TRUE, as-built: `createTurnFindingEntries`). FALSE settles it
\*   when the hook drafts it, as a request's own message was settled before.
\* OwnIds: both copies of a message carry one id (TRUE, as-built).
CONSTANTS KeepFailed, SlotFirst, ReadRule, GateEditsSlot, Host, SettleAtBranch,
          OwnIds
ASSUME ReadRule \in {"both", "newest", "record"}
ASSUME Host \in {"mcp", "pi"}

\* Two messages reach every order of an older and a newer copy.
MaxMsg == 2

\* A copy of message m, by what it holds (v): 0 all of it; 1 the gate took its
\* blocker out and left the rest (a slot edit); 2 the gate rewrote it as its
\* blockers alone (a record rewrite), so its one-shot parts are gone.
\* at: the last message staged when the copy was written. Only "newest" reads
\* it: a record is older than a slot's copy staged after it, and a rewrite is
\* newer than every copy there is, whatever message it rewrites.
None == [m |-> 0, v |-> 0, at |-> 0]
Copies == [m : 0..MaxMsg, v : 0..2, at : 0..MaxMsg]
Whole(m) == [m |-> m, v |-> 0, at |-> m]

VARIABLES
    rec,     \* the record's copy, None when absent, consumed or another's
    slot,    \* the slot's copy in the file
    held,    \* P's failed slot write: [on, over (the file's copy then), val]
    locked,  \* another process holds the store's lock
    step,    \* the write P's process still owes: [k, m, told, backed, v, took]
    staged,  \* the last message P's turn ends staged
    owed,    \* the staged message no request took yet; a newer one replaces it
    got,     \* per message, its deliveries to this life of P's process
    crashed, \* P's process died once
    retired, \* per message: 0 not retired, 1 slot edited, 2 the edit did not
             \*   reach the file: refused, or hidden by a newer held message
    retold,  \* messages whose retired blocker (v = 0) was later delivered
    forgot,  \* the message owed then that only its memory held, or 0
    draft,   \* pi host: what a hook returned and pi did not answer yet
    branch,  \* pi host: the entries of the active branch, each [id, m]
    dup,     \* messages the active branch holds in two entries
    lost     \* pi host: P's process died with the only copy of a slot write
pi == <<draft, branch, dup, lost>>
vars == <<rec, slot, held, locked, step, staged, owed, got, crashed, forgot, retired, retold, pi>>

NotHeld == [on |-> FALSE, over |-> None, val |-> None]
Idle == [k |-> "idle", m |-> 0, told |-> FALSE, backed |-> FALSE, v |-> 0,
         took |-> {}]

Init ==
    /\ rec = None /\ slot = None /\ held = NotHeld
    /\ locked = FALSE /\ step = Idle
    /\ staged = 0 /\ owed = 0
    /\ got = [m \in 1..MaxMsg |-> 0]
    /\ crashed = FALSE /\ forgot = 0
    /\ retired = [m \in 1..MaxMsg |-> 0] /\ retold = {}
    /\ draft = {} /\ branch = {} /\ dup = {} /\ lost = FALSE

\* `currentSlots`: the file's slot, with P's own failed write over it.
Slot == IF held.on /\ slot \in {held.over, None} THEN held.val ELSE slot

\* `waitingTurnEnd`: the copies the next request is told.
Waiting ==
    LET both == {Slot, rec} \ {None} IN
    CASE ReadRule = "both" \/ None \in {Slot, rec} -> both
      [] ReadRule = "newest" /\ None \notin {Slot, rec} ->
            IF Slot.m > rec.at THEN {Slot} ELSE {rec}
      [] ReadRule = "record" /\ None \notin {Slot, rec} -> {rec}

\* `updateDeliverySlot`.
WriteSlot(val) ==
    IF ~locked THEN slot' = val /\ held' = NotHeld
    ELSE /\ slot' = slot
         /\ held' = IF KeepFailed
                    THEN [on |-> TRUE, over |-> slot, val |-> val] ELSE held

\* `waitingTurnEnd().id`: the turn end gives the message one id and writes it
\* to both copies. OwnIds = FALSE is this PR's first draft: the slot's message
\* was known by the time of its stage and the record alone by its text.
Id == IF OwnIds THEN <<"id", IF Slot # None THEN Slot.m ELSE rec.m, 0>>
      ELSE IF Slot # None THEN <<"slot", Slot.m, 0>>
      ELSE <<"record", rec.m, rec.v>>
OnBranch == Waiting # {} /\ \E e \in branch : e.id = Id

\* A turn end of P stages its next message: the first of its two writes. On
\* the pi host it has settled what the branch holds before (`Hook`).
Stage ==
    /\ step = Idle /\ staged < MaxMsg /\ draft = {} /\ ~OnBranch
    /\ LET m == staged + 1
           copy == Whole(m) IN
       /\ staged' = m /\ owed' = m
       /\ step' = [Idle EXCEPT !.k = "stage", !.m = m]
       /\ IF SlotFirst THEN WriteSlot(copy) /\ rec' = rec
                       ELSE rec' = copy /\ UNCHANGED <<slot, held>>
    /\ UNCHANGED <<locked, got, crashed, forgot, retired, retold, pi>>

\* The record write can be refused while P lives (`cache_write_failed`, or a
\* turn end that throws off the gate). The slot then has the only new copy.
StageEnd ==
    /\ step.k = "stage"
    /\ LET copy == Whole(step.m) IN
       IF SlotFirst THEN rec' \in {copy, rec} /\ UNCHANGED <<slot, held>>
                    ELSE WriteSlot(copy) /\ rec' = rec
    /\ step' = Idle
    /\ UNCHANGED <<locked, staged, owed, got, crashed, forgot, retired, retold, pi>>

\* A request is told each copy in `copies`; two copies of one message are one
\* delivery of it.
Deliver(copies) ==
    LET ms == {c.m : c \in copies} IN
    /\ retold' = retold \cup {c.m : c \in {d \in copies : d.v = 0 /\ retired[d.m] # 0}}
    /\ got' = [m \in 1..MaxMsg |-> got[m] + IF m \in ms THEN 1 ELSE 0]
    /\ owed' = IF owed \in ms THEN 0 ELSE owed

\* P takes the waiting message and settles the record. `told`: the MCP Stop
\* hook has delivered it before its acknowledge settles anything; a pi request
\* delivers it once both copies are settled.
Take(told) ==
    /\ Host = "mcp" /\ step = Idle /\ Waiting # {}
    /\ step' = [Idle EXCEPT !.k = "take", !.told = told, !.backed = rec # None,
                            !.took = Waiting]
    /\ rec' = None
    /\ IF told THEN Deliver(Waiting) ELSE UNCHANGED <<got, owed, retold>>
    /\ UNCHANGED <<slot, held, locked, staged, crashed, forgot, retired, pi>>

TakeEnd ==
    /\ step.k = "take"
    /\ WriteSlot(None)
    /\ step' = Idle
    /\ IF ~step.told /\ (KeepFailed \/ ~locked \/ step.backed)
          THEN Deliver(step.took) ELSE UNCHANGED <<got, owed, retold>>
    /\ UNCHANGED <<rec, locked, staged, crashed, forgot, retired, pi>>

\* P holds a newer message over the file's copy of the record's, so the gate
\* judges the held one and the file keeps the blocker. Only a P that dies there,
\* with the newer message in neither file, shows it again.
Hidden == GateEditsSlot /\ slot.m = rec.m /\ Slot.m # rec.m

\* settleGuardRecord first calls retireFromSlots, which edits the message the
\* reader sees (`Slot`) and only if the record's blocker is in it. An edit that
\* is written also writes what P held over the file. A refused edit is not
\* held for a file-backed slot (it could undo another process's later take),
\* but an already held message is edited in this process even on refusal.
\* keep: something in the message is still true, so the slot keeps the rest
\* (v = 1) and the record its blockers (v = 2); otherwise both are cleared.
\* The edit acts only on the message selected (`at` under the lock), and stamps
\* are taken as distinct: the model keeps selection and edit one step.
GateRewrite(keep) ==
    /\ rec # None /\ rec.v = 0 /\ step = Idle /\ draft = {}
    /\ LET edited(copy) == IF keep THEN [copy EXCEPT !.v = 1] ELSE None
           edits == GateEditsSlot /\ Slot.m = rec.m IN
       /\ slot' = IF edits /\ ~locked THEN edited(Slot) ELSE slot
       /\ held' = IF ~edits THEN held
                  ELSE IF ~locked THEN NotHeld
                  ELSE IF held.on /\ held.val.m = rec.m
                       THEN [held EXCEPT !.val = edited(held.val)] ELSE held
    /\ owed' = IF ~keep /\ owed = rec.m THEN 0 ELSE owed
    /\ step' = [Idle EXCEPT !.k = "gate", !.m = rec.m, !.backed = locked \/ Hidden,
                            !.v = IF keep THEN 1 ELSE 0]
    /\ UNCHANGED <<rec, locked, staged, got, crashed, forgot, retired, retold, pi>>

\* Only the second write completes retirement. A crash between the writes, or
\* a refused record write, leaves the old record, so it has not committed a
\* retirement of that copy.
GateEnd ==
    /\ step.k = "gate"
    /\ \/ /\ rec' = IF step.v = 1
                     THEN [m |-> step.m, v |-> 2, at |-> staged] ELSE None
          /\ retired' = [retired EXCEPT ![step.m] = IF step.backed THEN 2 ELSE 1]
       \/ UNCHANGED <<rec, retired>>
    /\ step' = Idle
    /\ UNCHANGED <<slot, held, locked, staged, owed, got, crashed, forgot, retold, pi>>

OtherStage ==
    /\ rec # None /\ rec' = None
    /\ UNCHANGED <<slot, held, locked, step, staged, owed, got, crashed, forgot, retired, retold, pi>>

Lock ==
    /\ locked' = ~locked
    /\ UNCHANGED <<rec, slot, held, step, staged, owed, got, crashed, forgot, retired, retold, pi>>

\* P's process dies and its session resumes in another. What only its memory
\* held is gone: a message staged under a held lock is left to the record, the
\* one copy every release before #5999 S1 had. It is still owed; `forgot` names
\* it, so `NoLoss` excuses that one message and `NoLossEver` does not.
Crash ==
    /\ ~crashed /\ crashed' = TRUE
    /\ forgot' = IF held.on /\ held.val.m = owed THEN owed ELSE 0
    /\ held' = NotHeld /\ step' = Idle
    /\ got' = [m \in 1..MaxMsg |-> 0]
    /\ draft' = {}
    /\ UNCHANGED <<rec, slot, locked, staged, owed, retired, retold, branch, dup>>
    /\ lost' = (Host = "pi" /\ held.on)

\* One hook of the pi host (`settle`, then `draft`). What the branch holds is
\* settled; anything else is drafted, the same one again after a refusal.
Hook ==
    /\ Host = "pi" /\ step = Idle /\ draft = {} /\ Waiting # {}
    /\ LET settles == OnBranch \/ ~SettleAtBranch IN
       /\ rec' = IF settles THEN None ELSE rec
       /\ step' = IF settles THEN [Idle EXCEPT !.k = "settle"] ELSE Idle
       /\ draft' = IF OnBranch THEN {} ELSE {[id |-> Id, copies |-> Waiting]}
    /\ UNCHANGED <<slot, held, locked, staged, owed, got, crashed, forgot,
                   retired, retold, branch, dup, lost>>

HookEnd ==
    /\ step.k = "settle" /\ WriteSlot(None) /\ step' = Idle
    /\ UNCHANGED <<rec, locked, staged, owed, got, crashed, forgot, retired,
                   retold, pi>>

\* pi keeps the entry, or drops it: a later handler replaced the list, or pi
\* could not validate it. pi reports neither.
Answer(keeps) ==
    /\ step = Idle /\ draft # {} /\ draft' = {}
    /\ LET d == CHOOSE x \in draft : TRUE
           ms == {c.m : c \in d.copies} IN
       IF keeps
       THEN /\ Deliver(d.copies)
            /\ branch' = branch \cup {[id |-> d.id, m |-> m] : m \in ms}
            /\ dup' = dup \cup {m \in ms : \E e \in branch : e.m = m}
       ELSE UNCHANGED <<got, owed, retold, branch, dup>>
    /\ UNCHANGED <<rec, slot, held, locked, staged, crashed, forgot, retired,
                   step, lost>>

Next ==
    \/ Stage \/ StageEnd
    \/ \E told \in BOOLEAN : Take(told)
    \/ Hook \/ HookEnd \/ (\E keeps \in BOOLEAN : Answer(keeps))
    \/ TakeEnd \/ (\E keep \in BOOLEAN : GateRewrite(keep)) \/ GateEnd \/ OtherStage \/ Lock \/ Crash

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ rec \in Copies /\ slot \in Copies
    /\ held \in [on : BOOLEAN, over : Copies, val : Copies]
    /\ step.k \in {"idle", "stage", "take", "gate", "settle"}
    /\ retired \in [1..MaxMsg -> 0..2] /\ retold \subseteq 1..MaxMsg
    /\ owed \in 0..MaxMsg /\ forgot \in 0..MaxMsg

\* One life of P's process delivers no message twice.
NoReplay == \A m \in 1..MaxMsg : got[m] <= 1

\* A staged message no request took is in what the next request is told,
\* unless P's process died with the only copy of its slot write (`forgot`).
Told == {c.m : c \in Waiting}
NoLoss == (step = Idle /\ owed \notin {0, forgot}) => owed \in Told

\* And it is told with its one-shot parts, which no later turn end composes
\* again: not from the gate's rewrite alone.
NoPartLoss ==
    (step = Idle /\ owed \notin {0, forgot}) =>
        \E c \in Waiting : c.m = owed /\ c.v # 2

\* The same as NoLoss with no exception: the as-built code does not hold it
\* (`Open6075CrashForgets`).
NoLossEver == (step = Idle /\ owed # 0) => owed \in Told

\* A completed retirement does not later deliver its removed blocker,
\* except when the slot edit did not reach the file. The strict property
\* exposes that known gap under as-built switches (Open6075GateLockRefused).
NoRetiredDelivery == \A m \in retold : retired[m] = 2
NoRetiredDeliveryEver == retold = {}

\* #5905: the active branch holds a message in one entry. The exception: with
\* a slot write lost in a crash, an older copy is in the file, and the resumed
\* process tells it under its own id (`Open5905CrashRetells`).
OneEntry == ~lost => dup = {}
OneEntryEver == dup = {}

=============================================================================
