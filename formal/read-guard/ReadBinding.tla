---------------------------- MODULE ReadBinding ----------------------------
\* #5920: the binding gate only; FileTime and range checks remain ReadGuard's.
\* Versions represent disk content identities, not timestamps. A recorded write
\* preserves knowledge only over an accounted pre-image; an external write
\* clears that knowledge. Two writes cover external-then-own. Caller
\* reads deliver snapshots and never mint bindings. Partial, provisional and
\* mismatching snapshots cannot account for the whole current file.
EXTENDS Naturals
CONSTANTS RefreshBindings, WholeReadFallback
VARIABLES disk, binding, snapshot, delivered, whole, writer, phase, allowed, writes, known
vars == <<disk, binding, snapshot, delivered, whole, writer, phase, allowed, writes, known>>
Init == /\ disk = 0 /\ binding = 0 /\ snapshot = 0
        /\ delivered = TRUE /\ whole = TRUE /\ writer = "none"
        /\ phase = "write" /\ allowed = FALSE /\ writes = 0 /\ known = TRUE
Write == /\ phase = "write"
         /\ writes < 2
         /\ writer' \in {"own", "native-partial", "external"}
         /\ disk' = disk + 1
         /\ writes' = writes + 1
         /\ known' = (known /\ writer' # "external")
         /\ binding' = IF writer' # "external" /\ RefreshBindings /\ binding = disk
                       THEN disk' ELSE binding
         /\ phase' = "read"
         /\ UNCHANGED <<snapshot, delivered, whole, allowed>>
Read == /\ phase = "read"
        /\ snapshot' \in 0..disk
        /\ delivered' \in BOOLEAN /\ whole' \in BOOLEAN
        /\ phase' = "check"
        /\ UNCHANGED <<disk, binding, writer, allowed, writes, known>>
SkipRead == /\ phase = "read" /\ phase' = "check"
            /\ UNCHANGED <<disk, binding, snapshot, delivered, whole, writer, allowed, writes, known>>
Check == /\ phase = "check"
         /\ allowed' = (binding = disk \/
                        (WholeReadFallback /\ delivered /\ whole /\ snapshot = disk))
         /\ phase' = "done"
         /\ UNCHANGED <<disk, binding, snapshot, delivered, whole, writer, writes, known>>
MoreWrite == /\ phase = "read" /\ writes < 2 /\ phase' = "write"
             /\ UNCHANGED <<disk, binding, snapshot, delivered, whole, writer, allowed, writes, known>>
Next == Write \/ MoreWrite \/ Read \/ SkipRead \/ Check
Spec == Init /\ [][Next]_vars
\* Independent knowledge: a write we observed or every byte delivered now.
Accounted == known \/ (delivered /\ whole /\ snapshot = disk)
NoUnaccountedAllow == phase = "done" /\ allowed => Accounted
NoFalseBindingBlock == phase = "done" /\ Accounted => allowed
=============================================================================
