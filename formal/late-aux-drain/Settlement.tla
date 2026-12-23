----------------------------- MODULE Settlement -----------------------------
(***************************************************************************)
(* Final settlement drain (#6369 + #6094 slice 1, #6430 r2/r9/r10).        *)
(*                                                                         *)
(* One appended custom_message entry and one continuation may leave the    *)
(* settle path, at the tail of the message stream; the injected transcript *)
(* prefix is never rewritten. The auxiliary pair resolves as before         *)
(* (#6369). The settling session's OWN primary pair is read in place and   *)
(* marked in flight, then delivered on hand-off, kept watermarked only     *)
(* when it delivers a finding (#6430 interface A, r9 G1, r10 B1): settle   *)
(* never consumes a primary pair. A publication newer than its floor      *)
(* delivers what it holds, spending no re-arm budget so a later            *)
(* re-arm budget so a later publication is still visible to the commit     *)
(* absorb and turn end: a clean empty answer delivers no part and keeps the *)
(* pair watermarked at that publication (#6094), visible for a             *)
(* newer publication; a warning answer delivers a part and keeps it        *)
(* watermarked at that publication; a blocking answer records a blocker,   *)
(* delivers a part and keeps it watermarked at that publication. A         *)
(* standing answer that does not clear the supersede floor never processes *)
(* the pair.                                                               *)
(* The auxiliary has ONE allowance counted from its send: `allowance` is   *)
(* what is left of it when settle starts, 0 when already spent. A spent    *)
(* pair is still read once; unanswered it is expired and adds no wait. It  *)
(* is read again on each poll another pair pays for (an unresolved primary  *)
(* stands for that payer) and delivers then; with no payer it is gapped and *)
(* left pending (a later publication is not delivered here).                *)
(* A FOREIGN session's primary pair stays in the store, unprobed. An        *)
(* uncollected fresh own primary pair (no superseding answer at the bound, *)
(* or an abort) stays verbatim and records exactly one primary gap. A       *)
(* published finding held only by a running check is taken at the bound,    *)
(* the last read (#6471): "own-held". It is a part of an answer, so it     *)
(* retires no blocker and the pair is kept without a watermark. A kept     *)
(* primary pair (deliveredAnswerAtMs set) is never polled, never gapped,   *)
(* and delivers no finding twice: a newer same-blocker publication just    *)
(* reconciles and keeps the watermark, and a newer clean publication       *)
(* retires the blocker and leaves the pair at its delivered watermark. A   *)
(* The "drain" phase is one primary pair at successive turn ends (#6471).   *)
(* A partial answer retires no blocker, so the pair is the only thing that  *)
(* can release it: past its bound (charges = Bound) a pair whose server     *)
(* still has a recorded blocker is kept, uncharged. It leaves when an       *)
(* new mark replaces it, its client is gone or the store                    *)
(* evicts it, or the session resets.                                        *)
(* newer publication that ADDS findings (PublishMore, then a second settle *)
(* round, "kept-more") delivers what it adds: a check publishes in parts.  *)
(***************************************************************************)
EXTENDS Naturals, Sequences
CONSTANT Bound
VARIABLES phase, time, answer, primary, entries, continues, gaps, primaryGaps, prefix, live,
          allowance, auxState, pairKept, blocker, charges, left
settleVars == <<time, answer, primary, entries, continues, gaps, primaryGaps, prefix, live,
                allowance, auxState>>
drainVars == <<pairKept, blocker, charges, left>>
vars == <<phase, settleVars, drainVars>>

KeptStates == {"kept-unchanged", "kept-republish", "kept-restored-abort", "kept-clean",
               "kept-more"}

DrainInit == /\ phase = "drain" /\ time = 0 /\ answer = "pending" /\ primary = "absent"
             /\ entries = <<>> /\ continues = 0 /\ gaps = 0 /\ primaryGaps = 0
             /\ prefix = <<"earlier-injection">> /\ live = TRUE
             /\ allowance = 0 /\ auxState = "polling"
             /\ pairKept = TRUE /\ blocker \in BOOLEAN /\ charges = 0 /\ left = "no"
SettleInit == /\ phase = "turn" /\ time = 0 /\ answer = "pending"
        /\ primary \in {"absent", "foreign", "own-none", "own-standing",
                        "own-unsettled", "own-held", "own-clean", "own-warning", "own-blocker",
                        "kept-unchanged", "kept-republish", "kept-clean"}
        /\ entries = <<>> /\ continues = 0 /\ gaps = 0 /\ primaryGaps = 0
        /\ prefix = <<"earlier-injection">> /\ live = TRUE
        /\ allowance \in 0..Bound /\ auxState = "polling"
        /\ pairKept = FALSE /\ blocker = FALSE /\ charges = 0 /\ left = "no"
Init == SettleInit \/ DrainInit
Publish == /\ phase \in {"turn", "settle"} /\ answer = "pending"
           /\ answer' \in {"finding", "clean", "unattributed"}
           /\ UNCHANGED <<phase, time, primary, entries, continues, gaps, primaryGaps, prefix, live, allowance, auxState, drainVars>>
TurnEnd == /\ phase = "turn" /\ phase' = "settle"
           /\ UNCHANGED <<time, answer, primary, entries, continues, gaps, primaryGaps, prefix, live, allowance, auxState, drainVars>>
Tick == /\ phase = "settle" /\ time < Bound /\ time' = time + 1
        /\ UNCHANGED <<phase, answer, primary, entries, continues, gaps, primaryGaps, prefix, live, allowance, auxState, drainVars>>
Abort == /\ phase = "settle" /\ live /\ live' = FALSE
         /\ UNCHANGED <<phase, time, answer, primary, entries, continues, gaps, primaryGaps, prefix, allowance, auxState, drainVars>>

PrimaryOutcome(p, liveNow) ==
  IF p = "absent" THEN "absent"
  ELSE IF p = "foreign" THEN "foreign"
  ELSE IF p \in KeptStates /\ ~liveNow THEN "kept-restored-abort"
  ELSE IF ~liveNow THEN "own-restored-abort"
  ELSE IF p = "own-none" THEN "own-restored-none"
  ELSE IF p = "own-standing" THEN "own-restored-standing"
  ELSE IF p = "own-unsettled" THEN "own-restored-unsettled"
  ELSE IF p = "own-held" THEN "own-kept-held"
  ELSE IF p = "own-clean" THEN "own-clean-kept"
  ELSE IF p = "own-warning" THEN "own-kept-warning"
  ELSE IF p = "kept-clean" THEN "kept-clean"
  ELSE IF p = "kept-unchanged" THEN "kept-unchanged"
  ELSE IF p = "kept-republish" THEN "kept-republish"
  ELSE IF p = "kept-more" THEN "kept-more"
  ELSE "own-kept"
PrimaryPart(o) == o \in {"own-kept-warning", "own-kept", "own-kept-held", "kept-more"}
PrimaryGap(o) == o \in {"own-restored-none", "own-restored-standing",
                        "own-restored-unsettled", "own-restored-abort"}
PrimaryResolvable == primary \in {"absent", "foreign", "own-clean", "own-warning",
                                  "own-blocker", "kept-unchanged", "kept-republish",
                                  "kept-clean", "kept-more"}

Resolve(auxPart, auxGap) ==
  LET o == PrimaryOutcome(primary, live)
      part == auxPart \/ PrimaryPart(o)
  IN /\ primary' = o
     /\ primaryGaps' = IF PrimaryGap(o) THEN 1 ELSE primaryGaps
     /\ entries' = IF part THEN <<"late-entry">> ELSE entries
     /\ continues' = IF part THEN 1 ELSE 0
     /\ gaps' = IF auxGap THEN 1 ELSE gaps
     /\ phase' = "done"
     /\ UNCHANGED <<time, answer, prefix, live, allowance, auxState, drainVars>>
Expire == /\ phase = "settle" /\ live /\ time >= allowance /\ auxState = "polling"
          /\ answer \in {"pending", "unattributed"}
          /\ auxState' = "expired"
          /\ UNCHANGED <<phase, time, answer, primary, entries, continues, gaps, primaryGaps, prefix, live, allowance, drainVars>>
\* The primary classes that keep settle polling; the same value before and
\* after a live Resolve.
Paid == primary \in {"own-none", "own-standing", "own-unsettled",
                     "own-held", "own-kept-held",
                     "own-restored-none", "own-restored-standing",
                     "own-restored-unsettled"}
AuxRead == auxState = "polling" \/ Paid
AuxDelivers == AuxRead /\ answer = "finding"
Drain == /\ phase = "settle" /\ live
         /\ (auxState = "expired" \/ answer \in {"finding", "clean"})
         /\ (PrimaryResolvable \/ time = Bound)
         /\ Resolve(AuxDelivers,
                 auxState = "expired" /\ ~(Paid /\ answer \in {"finding", "clean"}))
BoundReached == /\ phase = "settle" /\ time = Bound /\ live /\ auxState = "polling"
                /\ answer \in {"pending", "unattributed"}
                /\ Resolve(FALSE, TRUE)
Stop == /\ phase = "settle" /\ ~live
        /\ Resolve(FALSE, FALSE)
\* A second settle round, with the auxiliary already consumed.
PublishMore == /\ phase = "done" /\ live
               /\ primary \in {"own-kept-held", "own-kept-warning", "own-kept"}
               /\ primary' = "kept-more" /\ phase' = "settle" /\ time' = 0
               /\ answer' = "clean" /\ auxState' = "polling"
               /\ entries' = <<>> /\ continues' = 0 /\ gaps' = 0
               /\ UNCHANGED <<primaryGaps, prefix, live, allowance, drainVars>>
\* One turn-end probe. "partial": a check still runs. "fixed" / "still": a
\* complete answer without / with the error. "broken": a later answer that
\* replaces a clean one with an error; the pair a clean answer keeps is what
\* lets a turn end see it. "nothing": nothing newer, or the probe failed.
\* Settling writes the pair unless it is spent and unheld.
Spent == charges = Bound
Settle == IF Spent /\ ~blocker
          THEN pairKept' = FALSE /\ left' = "bound" /\ UNCHANGED charges
          ELSE /\ charges' = IF Spent THEN charges ELSE charges + 1
               /\ UNCHANGED <<pairKept, left>>
DrainRead(read) ==
  /\ phase = "drain" /\ pairKept
  /\ IF read \in {"fixed", "broken"}
     THEN /\ blocker' = (read = "broken")
          /\ UNCHANGED <<pairKept, left, charges>>
     ELSE /\ Settle /\ UNCHANGED blocker
  /\ UNCHANGED <<phase, settleVars>>
Leave(why) == /\ phase = "drain" /\ pairKept /\ pairKept' = FALSE /\ left' = why
              /\ UNCHANGED <<phase, settleVars, blocker, charges>>
Replace == /\ phase = "drain" /\ pairKept /\ charges' = 0
           /\ UNCHANGED <<phase, settleVars, pairKept, blocker, left>>
Drains == \/ \E read \in {"partial", "fixed", "broken", "still", "nothing"} : DrainRead(read)
          \/ \E why \in {"gone", "evicted", "reset"} : Leave(why)
          \/ Replace
HeldBlockerHasPair == (phase = "drain" /\ blocker /\ ~pairKept) =>
  left \in {"gone", "evicted", "reset"}
Next == Drains \/ PublishMore \/ Publish \/ TurnEnd \/ Tick \/ Expire \/ Abort \/ Drain \/ BoundReached \/ Stop
Spec == Init /\ [][Next]_vars
TailOnly == prefix = <<"earlier-injection">>
ContinueWithEntry == continues = Len(entries) /\ continues <= 1
NoUnattributedClean == (phase = "done" /\ live /\ answer = "unattributed") => gaps = 1
NoCancelledGap == ~live => gaps = 0
NoSilentBound == (phase = "done" /\ live /\ answer = "pending") => gaps = 1
PrimaryGapMeansRestored == (phase = "done" /\ primaryGaps = 1) =>
  primary \in {"own-restored-none", "own-restored-standing",
               "own-restored-unsettled", "own-restored-abort"}
PrimaryRestoredGapped == (phase = "done" /\ primary \in
  {"own-restored-none", "own-restored-standing",
   "own-restored-unsettled", "own-restored-abort"}) => primaryGaps = 1
PrimaryStandingNotDelivered == (phase = "done" /\ primary = "own-restored-standing") =>
  primaryGaps = 1 /\ (IF AuxDelivers THEN continues = 1 ELSE continues = 0)
PrimarySupersedingDelivered == (phase = "done" /\
  primary \in {"own-clean-kept", "own-kept-warning", "own-kept",
               "own-kept-held", "kept-clean", "kept-unchanged", "kept-republish"}) => primaryGaps = 0
PrimaryForeignUntouched == (phase = "done" /\ primary = "foreign") =>
  primaryGaps = 0 /\ (IF live /\ AuxDelivers THEN continues = 1 ELSE continues = 0)
PrimaryBlockKept == (phase = "done" /\ primary = "own-kept") =>
  continues = 1 /\ primaryGaps = 0
PrimaryPartDelivered == (phase = "done" /\
  primary \in {"own-kept-warning", "own-kept", "own-kept-held"}) => continues = 1
PrimaryJoinedEntry == (phase = "done" /\ AuxDelivers /\
  primary \in {"own-kept-warning", "own-kept"}) =>
  Len(entries) = 1 /\ continues = 1
KeptOutputs == {"kept-unchanged", "kept-republish", "kept-restored-abort",
                "kept-clean"}
KeptNeverGapped == (phase = "done" /\ primary \in KeptOutputs) =>
  primaryGaps = 0
KeptNoSecondPart == (phase = "done" /\ primary \in KeptOutputs /\
  ~AuxDelivers) => continues = 0
KeptMoreDelivered == (phase = "done" /\ primary = "kept-more") =>
  continues = 1 /\ primaryGaps = 0
KeptCleanRetired == (phase = "done" /\ primary = "kept-clean") =>
  continues = (IF AuxDelivers THEN 1 ELSE 0) /\ primaryGaps = 0
PrimaryCleanKept == (phase = "done" /\
  primary = "own-clean-kept") =>
  continues = (IF AuxDelivers THEN 1 ELSE 0) /\ primaryGaps = 0
ExpiredIsGapped == (phase = "done" /\ live /\ auxState = "expired" /\
  answer \in {"pending", "unattributed"}) => gaps = 1
PaidPollDelivers == (phase = "done" /\ live /\ Paid /\ answer = "finding") =>
  continues = 1 /\ gaps = 0
ExpiredOnlyWhenSpent == auxState = "expired" => time >= allowance
=============================================================================
