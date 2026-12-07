---------------------------- MODULE ReadBinding ----------------------------
\* #5920: the binding gate only; FileTime and range checks remain ReadGuard's.
\* Versions represent disk content identities, not timestamps. A recorded write
\* accounts for its new bytes; an external write accounts for none. Caller
\* reads deliver snapshots and never mint bindings. Partial, provisional and
\* mismatching snapshots cannot account for the whole current file.
EXTENDS Naturals
CONSTANTS RefreshBindings, WholeReadFallback
VARIABLES disk, binding, snapshot, delivered, whole, writer, phase, allowed
vars == <<disk, binding, snapshot, delivered, whole, writer, phase, allowed>>
Init == /\ disk = 0 /\ binding = 0 /\ snapshot = 0
        /\ delivered = TRUE /\ whole = TRUE /\ writer = "none"
        /\ phase = "write" /\ allowed = FALSE
Write == /\ phase = "write"
         /\ writer' \in {"own", "partial", "external"}
         /\ disk' = 1
         /\ binding' = IF writer' = "own" /\ RefreshBindings THEN 1 ELSE binding
         /\ phase' = "read"
         /\ UNCHANGED <<snapshot, delivered, whole, allowed>>
Read == /\ phase = "read"
        /\ snapshot' \in {0, 1}
        /\ delivered' \in BOOLEAN /\ whole' \in BOOLEAN
        /\ phase' = "check"
        /\ UNCHANGED <<disk, binding, writer, allowed>>
SkipRead == /\ phase = "read" /\ phase' = "check"
            /\ UNCHANGED <<disk, binding, snapshot, delivered, whole, writer, allowed>>
Check == /\ phase = "check"
         /\ allowed' = (binding = disk \/
                        (WholeReadFallback /\ delivered /\ whole /\ snapshot = disk))
         /\ phase' = "done"
         /\ UNCHANGED <<disk, binding, snapshot, delivered, whole, writer>>
Next == Write \/ Read \/ SkipRead \/ Check
Spec == Init /\ [][Next]_vars
\* Independent knowledge: a write we observed or every byte delivered now.
Accounted == writer = "own" \/ (delivered /\ whole /\ snapshot = disk)
NoUnaccountedAllow == phase = "done" /\ allowed => Accounted
NoFalseBindingBlock == phase = "done" /\ Accounted => allowed
=============================================================================
