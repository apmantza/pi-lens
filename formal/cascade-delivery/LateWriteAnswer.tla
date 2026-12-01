-------------------------- MODULE LateWriteAnswer --------------------------
(* #5834: a write's dispatch captures its claim on the file's verdict
   (`latestWrites`, clients/cascade-format.ts) before awaiting; a newer write
   detaches it, also when that write never dispatches (an aborted bootstrap
   wait). An answer is recorded against its own write, so a detached one
   changes nothing the settle reads. *)
EXTENDS Naturals, FiniteSets
CONSTANT SlotOwnership
VARIABLES current, started, completed, answers, pending, latestAnswered
vars == <<current, started, completed, answers, pending, latestAnswered>>
Init == /\ current = 0
        /\ started = {}
        /\ completed = {}
        /\ answers = [w \in 0..2 |-> FALSE]
        /\ pending = TRUE
        /\ latestAnswered = FALSE
Write == /\ current < 2
         /\ current' = current + 1
         /\ started' = started \cup {current + 1}
         /\ latestAnswered' = FALSE
         /\ pending' = TRUE
         /\ UNCHANGED <<completed, answers>>
Answer(w) == /\ w \in started \ completed
             /\ completed' = completed \cup {w}
             /\ answers' = [answers EXCEPT
                    ![IF SlotOwnership THEN w ELSE current] = TRUE]
             /\ latestAnswered' = (latestAnswered \/ w = current)
             /\ UNCHANGED <<current, started, pending>>
Settle == /\ current > 0
          /\ pending' = IF answers[current] THEN FALSE ELSE pending
          /\ UNCHANGED <<current, started, completed, answers, latestAnswered>>
Next == Write \/ (\E w \in 1..2: Answer(w)) \/ Settle
Spec == Init /\ [][Next]_vars
NoLateAnswerRetires == ~pending => latestAnswered
\* The latest write's answer, once it completes, is stored: a model whose
\* Answer never stores passes NoLateAnswerRetires and would never retire.
LatestAnswerStored == latestAnswered => answers[current]
TypeOK == /\ current \in 0..2
          /\ started \subseteq 1..2
          /\ completed \subseteq started
          /\ answers \in [0..2 -> BOOLEAN]
          /\ pending \in BOOLEAN
          /\ latestAnswered \in BOOLEAN
=============================================================================
