----------------------------- MODULE FirstContact -----------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS RefCountedProbe, CapturedPullSignal, LoadFailureCause
VARIABLES readers, probe, timer, departed, pull, ambient, failed, timeout
vars == <<readers, probe, timer, departed, pull, ambient, failed, timeout>>
Init == /\ readers = {"A", "B"} /\ probe = "waiting" /\ timer = TRUE
        /\ departed = {} /\ pull = "idle" /\ ambient = TRUE /\ failed = FALSE /\ timeout = FALSE
Leave(i) == /\ i \in readers /\ probe = "waiting"
            /\ readers' = readers \ {i} /\ departed' = departed \cup {i}
            /\ LET stop == IF RefCountedProbe THEN readers' = {} ELSE i = "A"
               IN /\ probe' = IF stop THEN "aborted" ELSE probe
                  /\ timer' = ~stop
            /\ UNCHANGED <<pull, ambient, failed, timeout>>
End(cause) == /\ probe = "waiting" /\ probe' = cause /\ timer' = FALSE
              /\ UNCHANGED <<readers, departed, pull, ambient, failed, timeout>>
ClearSlot == /\ ambient /\ ambient' = FALSE
             /\ UNCHANGED <<readers, probe, timer, departed, pull, failed, timeout>>
SendPull == /\ pull = "idle" /\ pull' = "waiting"
            /\ UNCHANGED <<readers, probe, timer, departed, ambient, failed, timeout>>
EscapePull == /\ pull = "waiting" /\ pull' = "escaped"
              /\ timeout' = ~(CapturedPullSignal \/ ambient)
              /\ UNCHANGED <<readers, probe, timer, departed, ambient, failed>>
FailLoad == /\ ~failed /\ failed' = TRUE
            /\ UNCHANGED <<readers, probe, timer, departed, pull, ambient, timeout>>
Budget == /\ probe = "waiting" /\ failed
          /\ probe' = "load-failed" /\ timer' = FALSE
          /\ timeout' = ~LoadFailureCause
          /\ UNCHANGED <<readers, departed, pull, ambient, failed>>
Next == (\E i \in {"A", "B"}: Leave(i)) \/ End("answered") \/ End("client-died")
        \/ ClearSlot \/ SendPull \/ EscapePull \/ FailLoad \/ Budget
HasReaderKeepsProbe == (probe = "aborted") => readers = {}
NoOrphan == (readers = {} \/ probe # "waiting") => ~timer
NoFalseTimeout == ~timeout
Spec == Init /\ [][Next]_vars
=============================================================================
