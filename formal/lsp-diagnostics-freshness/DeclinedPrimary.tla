------------------------- MODULE DeclinedPrimary -------------------------
(***************************************************************************)
(* #5957: one .vue document, a TypeScript primary that may decline it, and *)
(* a Vue fallback.                                                         *)
(*                                                                         *)
(* The primary's launch is known only after it initialized: "served" is a  *)
(* classic launch whose initialization names @vue/typescript-plugin; any   *)
(* other launch (native, plugin-less, plugin not admitted) is "declined"   *)
(* (clients/lsp/servers/typescript.ts servesDocument, enforced at every    *)
(* acquisition exit by clients/lsp/client-registry.ts servesDocument).     *)
(*                                                                         *)
(* Actors:                                                                 *)
(*   - Acquire: the registry resolves the primary's launch for D;          *)
(*   - OpenPrimary: didOpen reaches the primary. Only a served launch gets *)
(*     it (I1). Mutant "openDeclined" opens a declined one too;            *)
(*   - OpenFallback: Vue receives D, only as the fallback of a declined    *)
(*     primary (VueServer fallbackFor "typescript"). Mutant "fallbackAlways"*)
(*     opens it beside a primary that serves;                              *)
(*   - the answers, each server's own, any time after its didOpen;         *)
(*   - Settle: the verdict. A served primary's answer is the verdict. A    *)
(*     settled declined-primary verdict is primary-unavailable; the        *)
(*     fallback cannot substitute its answer: the #5014 rule               *)
(*     (unansweredPrimaries, clients/lsp/index.ts) never lets a            *)
(*     fallbackFor alternate stand in for the owner. Mutant                *)
(*     "fallbackStandsIn" reports the fallback's answer instead.           *)
(*                                                                         *)
(* Not modelled: freshness of an answer (DiagnosticsFreshness), the bytes  *)
(* the server holds (ServerContent), crash, breaker and respawn (lsp-crash)*)
(* and a disabled TypeScript (R1 in the PR body).                          *)
(***************************************************************************)
EXTENDS Naturals
CONSTANT Mutant
VARIABLES launch, pOpen, fOpen, pAns, fAns, verdict
vars == <<launch, pOpen, fOpen, pAns, fAns, verdict>>

Answer == {"none", "clean", "finding"}
Verdicts == {"pending", "clean", "findings", "primary-unavailable"}

Init == /\ launch = "none" /\ pOpen = FALSE /\ fOpen = FALSE
        /\ pAns = "none" /\ fAns = "none" /\ verdict = "pending"

Acquire == /\ launch = "none"
           /\ launch' \in {"served", "declined"}
           /\ UNCHANGED <<pOpen, fOpen, pAns, fAns, verdict>>

OpenPrimary == /\ ~pOpen
               /\ (launch = "served"
                   \/ (Mutant = "openDeclined" /\ launch = "declined"))
               /\ pOpen' = TRUE
               /\ UNCHANGED <<launch, fOpen, pAns, fAns, verdict>>

OpenFallback == /\ ~fOpen
                /\ (launch = "declined"
                    \/ (Mutant = "fallbackAlways" /\ launch = "served"))
                /\ fOpen' = TRUE
                /\ UNCHANGED <<launch, pOpen, pAns, fAns, verdict>>

PrimaryAnswer == /\ pOpen /\ pAns = "none"
                 /\ pAns' \in {"clean", "finding"}
                 /\ UNCHANGED <<launch, pOpen, fOpen, fAns, verdict>>

FallbackAnswer == /\ fOpen /\ fAns = "none"
                  /\ fAns' \in {"clean", "finding"}
                  /\ UNCHANGED <<launch, pOpen, fOpen, pAns, verdict>>

VerdictOf(a) == IF a = "clean" THEN "clean" ELSE "findings"

Settle ==
  /\ verdict = "pending"
  /\ \/ /\ launch = "served" /\ pAns # "none"
        /\ verdict' = VerdictOf(pAns)
     \/ /\ launch = "declined" /\ Mutant # "fallbackStandsIn"
        /\ verdict' = "primary-unavailable"
     \/ /\ launch = "declined" /\ Mutant = "fallbackStandsIn" /\ fAns # "none"
        /\ verdict' = VerdictOf(fAns)
  /\ UNCHANGED <<launch, pOpen, fOpen, pAns, fAns>>

Next == Acquire \/ OpenPrimary \/ OpenFallback \/ PrimaryAnswer
        \/ FallbackAnswer \/ Settle
Spec == Init /\ [][Next]_vars

TypeOK == /\ launch \in {"none", "served", "declined"}
          /\ pOpen \in BOOLEAN /\ fOpen \in BOOLEAN
          /\ pAns \in Answer /\ fAns \in Answer /\ verdict \in Verdicts

(* I1: no didOpen reaches the primary unless its launch serves the document. *)
OpenOnlyServed == pOpen => launch = "served"
(* #5014: a declined primary reads primary-unavailable, never an answer. *)
DeclinedNeverAnswered ==
  launch = "declined" => verdict \in {"pending", "primary-unavailable"}
(* The fallback is only for a declined primary (T6 aggregate scope). *)
FallbackOnlyDeclined == fOpen => launch = "declined"
=============================================================================
