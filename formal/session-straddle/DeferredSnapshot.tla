-------------------------- MODULE DeferredSnapshot --------------------------
EXTENDS Naturals
CONSTANT CaptureWarmupGeneration
VARIABLES generation, armed, saved, finished
vars == <<generation, armed, saved, finished>>
Init == /\ generation = 1 /\ armed = 1 /\ saved = 0 /\ finished = FALSE
Replace == /\ generation = 1 /\ generation' = 2
           /\ UNCHANGED <<armed, saved, finished>>
Fire == /\ ~finished /\ finished' = TRUE
        /\ saved' = IF ~CaptureWarmupGeneration \/ generation = armed THEN generation ELSE 0
        /\ UNCHANGED <<generation, armed>>
Next == Replace \/ Fire
NoCrossSessionSave == saved = 0 \/ saved = armed
Spec == Init /\ [][Next]_vars
=============================================================================
