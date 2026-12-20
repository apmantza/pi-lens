------------------------ MODULE ChildPublication ------------------------
\* #6405 B15: identity intake waits outside the mutation tail. Either kind
\* can finish after shutdown, replacement registration, and a newer child
\* using the same pid. One row represents that pid; its value is its owner.
\* Publication is the read/modify step under the registry lock. Filesystem
\* errors, lock leases and removal are covered by the sibling models.
EXTENDS Naturals
VARIABLES gen, host, row, pending, queued
vars == <<gen, host, row, pending, queued>>
Kinds == {"lsp", "owned"}
Ops == [generation : 1..2, kind : Kinds]
Init == /\ gen = 1 /\ host = TRUE /\ row = 0
        /\ pending = {} /\ queued = {}
Intake(op) == /\ host /\ op.generation = gen /\ op \notin queued
              /\ pending' = pending \cup {op}
              /\ queued' = queued \cup {op}
              /\ UNCHANGED <<gen, host, row>>
End == /\ gen = 1 /\ gen' = 2 /\ host' = FALSE /\ row' = 0
       /\ UNCHANGED <<pending, queued>>
Register == /\ gen = 2 /\ ~host /\ host' = TRUE
            /\ UNCHANGED <<gen, row, pending, queued>>
CanPublish(op) == op.generation = gen
\* Pre-fix: only missing-entry synthesis was fenced.
MissingEntryOnly(op) == host \/ op.generation = gen
PublishIf(op, admitted) ==
    /\ op \in pending
    /\ pending' = pending \ {op}
    /\ IF admitted /\ (host \/ op.kind = "lsp")
       THEN /\ host' = TRUE /\ row' = op.generation
       ELSE UNCHANGED <<host, row>>
    /\ UNCHANGED <<gen, queued>>
Publish(op) == PublishIf(op, CanPublish(op))
BugPublish(op) == PublishIf(op, MissingEntryOnly(op))
Next == End \/ Register \/ (\E op \in Ops : Intake(op) \/ Publish(op))
Spec == Init /\ [][Next]_vars
BugNext == End \/ Register \/ (\E op \in Ops : Intake(op) \/ BugPublish(op))
BugSpec == Init /\ [][BugNext]_vars
TypeOK == /\ gen \in 1..2 /\ host \in BOOLEAN /\ row \in 0..2
          /\ pending \subseteq Ops /\ queued \subseteq Ops
NoForeignChild == row = 0 \/ row = gen
==========================================================================
