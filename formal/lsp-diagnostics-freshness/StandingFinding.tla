--------------------------- MODULE StandingFinding ---------------------------
(* #6592. One open document of a pull server that also pushes: every pull
   answers an empty set, and the finding is only pushed (rust-analyzer's cargo
   check). The server checks the text on disk after a save and after nothing
   else, publishes a finding each time, and publishes an empty set only when it
   withdraws a finding. It starts with the finding published and stored.
   Send is a touch of any kind: the same text again, or the fixed text with its
   save. It clears the stored push. Receive may drop a withdrawal (it named an
   older version, or came while the server was loading).
   Not covered: a finding dropped at receipt, text that is not on disk, and a
   finding the server never pushed. *)
EXTENDS Naturals, Sequences
CONSTANTS Mutant, MaxSends
ASSUME Mutant \in {"none", "noRecord", "storedOnly", "noSave"}
VARIABLES broken, shown, checking, wire, stored, standing, sends
vars == <<broken, shown, checking, wire, stored, standing, sends>>
Init ==
    /\ broken = TRUE /\ shown = TRUE /\ checking = FALSE /\ wire = <<>>
    /\ stored = TRUE /\ standing = TRUE /\ sends = 0
Verdict ==
    IF stored THEN "finding"
    ELSE IF standing /\ Mutant /= "noRecord" THEN "unconfirmed" ELSE "clean"
Send(fix) ==
    /\ sends < MaxSends /\ sends' = sends + 1
    /\ (fix => broken)
    /\ broken' = (broken /\ ~fix)
    /\ stored' = FALSE
    /\ checking' = (checking \/ fix \/ (standing /\ Mutant /= "noSave"))
    /\ UNCHANGED <<shown, wire, standing>>
Check ==
    /\ checking /\ checking' = FALSE
    /\ wire' = IF broken \/ shown THEN Append(wire, broken) ELSE wire
    /\ shown' = broken
    /\ UNCHANGED <<broken, stored, standing, sends>>
Receive(drop) ==
    /\ wire /= <<>> /\ wire' = Tail(wire)
    /\ (drop => ~Head(wire))
    /\ stored' = IF drop THEN stored ELSE Head(wire)
    /\ standing' = IF drop /\ Mutant = "storedOnly" THEN standing ELSE Head(wire)
    /\ UNCHANGED <<broken, shown, checking, sends>>
Next == (\E fix \in BOOLEAN : Send(fix)) \/ Check \/ (\E d \in BOOLEAN : Receive(d))
Spec == Init /\ [][Next]_vars
TypeOK ==
    /\ {broken, shown, checking, stored, standing} \subseteq BOOLEAN
    /\ sends \in 0..MaxSends
NoFalseClean == Verdict = "clean" => ~broken
(* Nothing is left to come: the server is idle and every publish was read. *)
Settles == (~checking /\ wire = <<>>) => Verdict /= "unconfirmed"
=============================================================================
