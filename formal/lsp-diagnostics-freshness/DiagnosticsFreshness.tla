------------------------- MODULE DiagnosticsFreshness -------------------------
(***************************************************************************)
(* Push-diagnostics freshness for one touch of one open document, between  *)
(* the LSP client (clients/lsp/client.ts) and a push-only server.          *)
(*                                                                         *)
(* Actors:                                                                 *)
(*  - touch A, the pipeline's lsp_sync touch (LSPService.touchFile,        *)
(*    clients/lsp/index.ts). It reads the per-path baseline                *)
(*    (getDiagnosticsVersionForPath), then notify.open ->                  *)
(*    handleNotifyOpenOnce (client.ts): the document is open, so it        *)
(*    bumps documentVersions, clears the path's diagnostics and sends      *)
(*    didChange in ONE tick; markTouched runs after the send               *)
(*    resolves (lsp/index.ts);                                             *)
(*  - the waiter. SkippedWait = FALSE: A itself waits with minVersion =    *)
(*    its baseline (lsp/index.ts). SkippedWait = TRUE: the dispatch        *)
(*    runner's touch B, same content, finds A's markTouched entry          *)
(*    (shouldSkipNotify), sends nothing, and waits with no baseline        *)
(*    (lsp/index.ts);                                                      *)
(*  - clientWaitForDiagnostics (client.ts): the early return               *)
(*    (fresh && !isVersionStale && non-empty cache), else a listener whose *)
(*    onDiagnostics re-checks and (re)arms a quiet-window timer that       *)
(*    resolves the wait; a timeout also resolves it. touchFile then reads  *)
(*    getDiagnostics (lsp/index.ts) after further awaits;                  *)
(*  - the publishDiagnostics handler (client.ts): seed-first-              *)
(*    push stores at once, otherwise a per-path debounce timer that checks *)
(*    isSupersededPush when it fires; a clear cancels that timer;          *)
(*  - the server: reads client messages in order; publishes diagnostics    *)
(*    for the content it last read (or, AsyncServer, for the one before:   *)
(*    an analysis that started before the latest change), stamped with the *)
(*    version iff VersionedServer. Server-to-client messages are FIFO.     *)
(*                                                                         *)
(* Content ghost: the client sends content k as version k, so a publish's  *)
(* `cv` is the content version it was computed for, whether or not the     *)
(* server puts it on the wire (`dv`). The touch's content is version 1.    *)
(***************************************************************************)
EXTENDS Integers, Sequences

CONSTANTS
    VersionedServer, \* TRUE: publishes carry the document version
    SkippedWait,     \* TRUE: the waiter is the skipped dispatch touch (no baseline)
    SeedFirstPush,   \* strategy.seedFirstPush (else the debounce-timer path)
    AsyncServer,     \* TRUE: a publish may be for the content before the last read
    Preserve,        \* resync keeps diagnostics (preserveDiagnostics; not touchFile's own notify)
    Fence,           \* the fix (#3484): a fence request goes out with the didChange;
                     \* version-less publishes are dropped until its response arrives.
                     \* The code fences only servers marked diagnosticsFence: "reply-first".
    ReplyFirst,      \* the server answers a fence before it publishes for content it read
                     \* after that fence's didChange (measured: yaml, intelephense). FALSE
                     \* lets it publish the new content first (docker-langserver).
    MaxPubs,         \* bound on server publishes
    Backlog,         \* #6230 PUBLISH_VERSION: a version-less publication pairs
                     \* to the send ordinal current when it arrives
                     \* (recordPublicationReceipt, diagnostic-evidence.ts). A
                     \* stored version-less answer whose paired send is no longer
                     \* the latest send reads unattributed (readStoredAnswer); an
                     \* unattributed empty answer is no answer, and an
                     \* unattributed finding is listed but stands no wait (L2).
                     \* #6549: so is an empty answer that arrives while an
                     \* older send may still be owed one (`overtaken`).
                     \* Declared ambiguous/lapsed marks also keep a receipt
                     \* unattributed; this family models no declared deviation.
    PreOwed,         \* the answer to content 0 was still owed when the touch sent
                     \* content 1 (a burst of two edits)
    OncePerRead,     \* the server publishes once per content it reads, in order
                     \* (FALSE: it may publish any content again, as before #6230)
    Coalesce,        \* with OncePerRead: the server may read the next content before
                     \* it publishes for the last, and then publishes once for both
                     \* (measured: yaml-language-server 2.0.0, intelephense)
    Mutant           \* "none" or a removed guard, see below

(* Mutant: "none" | "noClear" (handleNotifyOpenOnce skips the clear)       *)
(*   | "noSuperseded" (isSupersededPush always false)                      *)
(*   | "noVersionStale" (isVersionStale always false)                      *)
(*   | "noGuards" (both of the above) | "fenceLate" (the fence is sent and *)
(*   armed after the didChange send resolves, not in the same tick)        *)
(*   | "findingSettles" (an unattributed finding settles a wait, the      *)
(*   pre-L2 reading, for MutBacklogFindingSettles)                         *)
(*   | "overtakenCounts" (an empty answer pairs to the latest send while   *)
(*   an older one is owed, as before #6549)                                *)

NONE == -1          \* "no version": undefined in the code

VARIABLES
    phase,      \* touch A: "start" | "based" | "sent" | "done"
    baseline,   \* A's per-path baseline (diagnosticsVersionForPath)
    cliVer,     \* documentVersions.get(path)
    cache,      \* pushDiagnostics entry: [has, cv (ghost), ne (non-empty)]
    docVerRec,  \* diagnosticDocVersions.get(path), or NONE
    stamp,      \* diagnosticsVersionsByPath.get(path), 0 when absent
    gctr,       \* the client-global diagnosticsVersion counter
    timer,      \* the handler's pending debounce entry: [on, cv, dv, ne]
    fencing,    \* candidate fix: a fence is outstanding
    wire,       \* client -> server messages not yet read
    srvVer,     \* content version the server last read
    srvPrev,    \* the content version before that
    pubs,       \* server -> client messages not yet handled (FIFO)
    npubs,
    w,          \* waiter: "idle" | "listen" | "armed" | "resolved" | "read"
    how,        \* how the wait resolved: "none" | "settled" | "timeout"
    result,     \* the cache entry touchFile read: [has, cv, ne]
    sentC,      \* sends counted for the path (publicationCountsForPath.sent)
    pair,       \* send ordinal the stored version-less answer paired with at
                \* receipt (NONE: no stored version-less answer)
    ans,        \* receipts credited to sends (`answered` in the send ledger)
    unpub       \* OncePerRead: contents the server read and has not published for

vars == <<phase, baseline, cliVer, cache, docVerRec, stamp, gctr, timer,
          fencing, wire, srvVer, srvPrev, pubs, npubs, w, how, result,
          sentC, pair, ans, unpub>>
backlogVars == <<sentC, pair, ans, unpub>>

Empty == [has |-> FALSE, cv |-> NONE, ne |-> FALSE]
NoTimer == [on |-> FALSE, cv |-> NONE, dv |-> NONE, ne |-> FALSE, pair |-> NONE]

Init ==
    /\ phase = "start"
    /\ baseline = NONE
    /\ cliVer = 0              \* the document is open at version 0 ...
    /\ cache = Empty
    /\ docVerRec = NONE
    /\ stamp = 0
    /\ gctr = 0
    /\ timer = NoTimer
    /\ fencing = FALSE
    /\ wire = << >>
    /\ srvVer = 0              \* ... and the server has read it
    /\ srvPrev = 0
    /\ pubs = << >>
    /\ npubs = 0
    /\ w = "idle"
    /\ how = "none"
    /\ result = Empty
    /\ sentC = 1
    /\ pair = NONE
    /\ ans = IF PreOwed THEN 0 ELSE 1
    /\ unpub = IF OncePerRead /\ PreOwed THEN << 0 >> ELSE << >>

-----------------------------------------------------------------------------
\* Client-side predicates, as the code computes them.

\* isSupersededPush (client.ts). documentVersions always has the path here.
Superseded(dv) == Mutant \notin {"noSuperseded", "noGuards"} /\ dv # NONE /\ dv < cliVer

\* The waiter's minVersion: A's baseline, or undefined for the skipped touch.
MinV == IF SkippedWait THEN NONE ELSE baseline

\* hasFreshDiagnostics (client.ts), over a given stamp.
FreshAt(st) == MinV = NONE \/ st > MinV

\* isVersionStale (client.ts), over a given recorded version.
StaleAt(rec) == Mutant \notin {"noVersionStale", "noGuards"} /\ rec # NONE /\ rec < cliVer

\* clearDiagnosticsForPath (client.ts): cache, pending timer,
\* diagnosticDocVersions and the per-path stamp.
ClearVars == /\ cache' = Empty
             /\ timer' = NoTimer
             /\ docVerRec' = NONE
             /\ stamp' = 0

\* #6230 PUBLISH_VERSION (arrival-ordinal rule): a version-less publication
\* pairs to the send ordinal current when it arrived. The stored answer reads
\* unattributed once a newer send exists (pushBindingOf, readStoredAnswer).
Unattributed == Backlog /\ pair # NONE /\ pair # sentC

\* #6549: an empty set that arrives with an older send still owed may be that
\* send's answer: 0 pairs it to no send. A finding stands whichever it answers.
\* The code also writes the debt off after a quiet spell (not modelled).
PairAt(p) == IF p.dv # NONE THEN NONE
             ELSE IF Backlog /\ ~p.ne /\ ans + 1 < sentC /\ Mutant # "overtakenCounts"
                    THEN 0 ELSE sentC

\* The stored answer settles a wait (readStoredAnswer, #6230 L2): a finding
\* stays listed (I1), but neither a finding nor an empty version-less answer
\* settles while its send binding is unattributed.
Stands(ne, un) == ~un \/ (Mutant = "findingSettles" /\ ne)

\* Store + emit (client.ts, setupIncomingHandlers): cache the publish, record its version
\* (only when it carries one), bump the stamp, and run the waiter's
\* onDiagnostics synchronously: it (re)arms the quiet-window timer when fresh
\* and not stale; otherwise it returns and leaves an armed timer armed. With
\* Backlog an answer that does not stand disarms it: the code's quiet timer
\* re-checks the stored answer when it fires (`answerStored`). A fence reply
\* since the send settles the backlog (`presumedLost` takes what is owed).
Store(p, pPair) ==
    LET rec == IF p.dv # NONE THEN p.dv ELSE NONE
        st  == gctr + 1
        pr  == IF p.dv = NONE THEN pPair ELSE NONE
        un  == Backlog /\ p.dv = NONE /\ pPair # sentC
        ok  == FreshAt(st) /\ ~StaleAt(rec) /\ Stands(p.ne, un)
    IN /\ cache' = [has |-> TRUE, cv |-> p.cv, ne |-> p.ne]
       /\ docVerRec' = rec
       /\ gctr' = st
       /\ stamp' = st
       /\ w' = IF w \in {"listen", "armed"} /\ ok THEN "armed"
                ELSE IF Backlog /\ w = "armed" THEN "listen" ELSE w
       /\ pair' = pr

-----------------------------------------------------------------------------
\* Touch A.

\* touchFile reads the per-path baseline before its notify (clients/lsp/index.ts).
Baseline ==
    /\ phase = "start"
    /\ phase' = "based"
    /\ baseline' = stamp
    /\ UNCHANGED <<cliVer, cache, docVerRec, stamp, gctr, timer, fencing, wire,
                   srvVer, srvPrev, pubs, npubs, w, how, result>>
    /\ UNCHANGED backlogVars

\* The notify-queue runner: handleNotifyOpenOnce's open-document branch bumps
\* the version, clears (unless preserveDiagnostics) and calls sendNotification,
\* all before its first await: one step. With Fence the fence request is sent
\* in the same tick (a request is ordered at sendRequest call time too).
RunnerStart ==
    /\ phase = "based"
    /\ phase' = "sent"
    /\ cliVer' = 1
    /\ IF Preserve \/ Mutant = "noClear"
         THEN UNCHANGED <<cache, timer, docVerRec, stamp>>
         ELSE ClearVars
    \* noteAnswerableSend: the send moves the path's send ordinal.
    /\ sentC' = sentC + 1
    /\ UNCHANGED <<pair, ans, unpub>>
    /\ IF Fence /\ Mutant # "fenceLate"
         THEN /\ wire' = wire \o << [k |-> "change", v |-> 1], [k |-> "fence", v |-> NONE] >>
              /\ fencing' = TRUE
         ELSE /\ wire' = Append(wire, [k |-> "change", v |-> 1])
              /\ UNCHANGED fencing
    /\ UNCHANGED <<baseline, gctr, srvVer, srvPrev, pubs, npubs, w, how, result>>

\* The send resolves; markTouched records A's content (clients/lsp/index.ts).
RunnerFinish ==
    /\ phase = "sent"
    /\ phase' = "done"
    \* fenceLate mutant: the fence is sent and armed after the await.
    /\ IF Fence /\ Mutant = "fenceLate"
         THEN /\ wire' = Append(wire, [k |-> "fence", v |-> NONE])
              /\ fencing' = TRUE
         ELSE UNCHANGED <<wire, fencing>>
    /\ UNCHANGED <<baseline, cliVer, cache, docVerRec, stamp, gctr, timer,
                   srvVer, srvPrev, pubs, npubs, w, how, result>>
    /\ UNCHANGED backlogVars

-----------------------------------------------------------------------------
\* The waiter: A after its notify, or the skipped touch B after A's markTouched.

\* storedAnswerSettles / readStoredAnswer (#6013, #6230): a non-empty stored
\* answer, an attributed version-less answer (Backlog), or an empty one whose
\* publish named a version (diagnosticDocVersions has the path) for a wait
\* that sent a version (`minVersion`, so MinV # NONE). A wait with no baseline
\* cannot say a versioned empty answer is the current one's (a dependency
\* change does not move it; `DependencyAnswer.tla`, mutant "versionClause").
StoredAnswer == cache.has /\ ~Unattributed /\ (cache.ne \/ (Backlog /\ pair # NONE) \/ (MinV # NONE /\ docVerRec # NONE))

\* clientWaitForDiagnostics entry: the early return, or register the
\* listener, in one synchronous tick (client.ts, clientWaitForDiagnostics).
WaitStart ==
    /\ w = "idle"
    /\ phase = "done"
    /\ IF FreshAt(stamp) /\ ~StaleAt(docVerRec) /\ StoredAnswer
         THEN /\ w' = "resolved"
              /\ how' = "settled"
         ELSE /\ w' = "listen"
              /\ UNCHANGED how
    /\ UNCHANGED <<phase, baseline, cliVer, cache, docVerRec, stamp, gctr, timer,
                   fencing, wire, srvVer, srvPrev, pubs, npubs, result>>
    /\ UNCHANGED backlogVars

\* The waiter's quiet-window timer fires: resolve (no re-check).
WaitSettle ==
    /\ w = "armed"
    /\ w' = "resolved"
    /\ how' = "settled"
    /\ UNCHANGED <<phase, baseline, cliVer, cache, docVerRec, stamp, gctr, timer,
                   fencing, wire, srvVer, srvPrev, pubs, npubs, result>>
    /\ UNCHANGED backlogVars

\* The wait's own budget lapses.
WaitTimeout ==
    /\ w \in {"listen", "armed"}
    /\ w' = "resolved"
    /\ how' = "timeout"
    /\ UNCHANGED <<phase, baseline, cliVer, cache, docVerRec, stamp, gctr, timer,
                   fencing, wire, srvVer, srvPrev, pubs, npubs, result>>
    /\ UNCHANGED backlogVars

\* touchFile reads getDiagnostics after further awaits (clients/lsp/index.ts).
Read ==
    /\ w = "resolved"
    /\ w' = "read"
    /\ result' = cache
    /\ UNCHANGED <<phase, baseline, cliVer, cache, docVerRec, stamp, gctr, timer,
                   fencing, wire, srvVer, srvPrev, pubs, npubs, how>>
    /\ UNCHANGED backlogVars

-----------------------------------------------------------------------------
\* The server.

ServerRead ==
    /\ wire # << >>
    /\ LET m == Head(wire) IN
         IF m.k = "change"
           THEN /\ srvPrev' = srvVer
                /\ srvVer' = m.v
                /\ UNCHANGED pubs
                \* OncePerRead: the server answers each content before it reads
                \* the next, unless it coalesces them into one answer.
                /\ IF OncePerRead
                     THEN /\ unpub = << >> \/ Coalesce
                          /\ unpub' = << m.v >>
                     ELSE UNCHANGED unpub
           ELSE /\ pubs' = Append(pubs, [k |-> "fenceReply", cv |-> NONE, dv |-> NONE, ne |-> FALSE])
                /\ UNCHANGED <<srvVer, srvPrev, unpub>>
    /\ wire' = Tail(wire)
    /\ UNCHANGED <<phase, baseline, cliVer, cache, docVerRec, stamp, gctr, timer,
                   fencing, npubs, w, how, result>>
    /\ UNCHANGED <<sentC, pair, ans>>

ServerPublish ==
    /\ npubs < MaxPubs
    /\ OncePerRead => unpub # << >>
    \* ReplyFirst: after reading a didChange, no publish until the fence sent
    \* with it has been read (and answered).
    /\ ~(ReplyFirst /\ wire # << >> /\ Head(wire).k = "fence")
    /\ \E c \in (IF OncePerRead THEN {Head(unpub)}
                  ELSE IF AsyncServer THEN {srvVer, srvPrev} ELSE {srvVer}),
          ne \in BOOLEAN :
         pubs' = Append(pubs, [k |-> "pub", cv |-> c,
                               dv |-> IF VersionedServer THEN c ELSE NONE, ne |-> ne])
    /\ npubs' = npubs + 1
    /\ IF OncePerRead THEN unpub' = Tail(unpub) ELSE UNCHANGED unpub
    /\ UNCHANGED <<phase, baseline, cliVer, cache, docVerRec, stamp, gctr, timer,
                   fencing, wire, srvVer, srvPrev, w, how, result>>
    /\ UNCHANGED <<sentC, pair, ans>>

-----------------------------------------------------------------------------
\* The publishDiagnostics handler (client.ts).

ClientReceive ==
    /\ pubs # << >>
    /\ pubs' = Tail(pubs)
    /\ LET p == Head(pubs) IN
       IF p.k = "fenceReply"
         THEN /\ fencing' = FALSE
              \* noteSendsRead: the next receipt answers every send so far.
              /\ ans' = IF ans < sentC - 1 THEN sentC - 1 ELSE ans
              /\ UNCHANGED <<cache, docVerRec, stamp, gctr, timer, w, pair>>
       ELSE IF Fence /\ fencing /\ p.dv = NONE
         THEN /\ UNCHANGED <<fencing, cache, docVerRec, stamp, gctr, timer, w, pair, ans>>   \* fix: dropped
       ELSE IF SeedFirstPush /\ ~cache.has
         THEN /\ IF Superseded(p.dv)
                   THEN /\ UNCHANGED <<cache, docVerRec, stamp, gctr, w, pair>>
                   ELSE Store(p, PairAt(p))
              /\ ans' = IF ans < sentC THEN ans + 1 ELSE ans
              /\ UNCHANGED <<fencing, timer>>
         ELSE /\ timer' = [on |-> TRUE, cv |-> p.cv, dv |-> p.dv, ne |-> p.ne,
                           pair |-> PairAt(p)]
              /\ ans' = IF ans < sentC THEN ans + 1 ELSE ans
              /\ UNCHANGED <<fencing, cache, docVerRec, stamp, gctr, w, pair>>
    /\ UNCHANGED <<phase, baseline, cliVer, wire, srvVer, srvPrev, npubs, how, result>>
    /\ UNCHANGED <<sentC, unpub>>

\* The handler's debounce timer fires and re-checks isSupersededPush.
TimerFire ==
    /\ timer.on
    /\ timer' = NoTimer
    /\ IF Superseded(timer.dv)
         THEN /\ UNCHANGED <<cache, docVerRec, stamp, gctr, w, pair>>
         ELSE Store(timer, timer.pair)
    /\ UNCHANGED <<phase, baseline, cliVer, fencing, wire, srvVer, srvPrev, pubs,
                   npubs, how, result>>
    /\ UNCHANGED <<sentC, ans, unpub>>

Next == Baseline \/ RunnerStart \/ RunnerFinish \/ WaitStart \/ WaitSettle
        \/ WaitTimeout \/ Read \/ ServerRead \/ ServerPublish \/ ClientReceive
        \/ TimerFire

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------

\* A wait that settled on diagnostics (early return or quiet window) hands
\* touchFile diagnostics computed for the content this touch sent (version 1),
\* or for newer content, never for older content. An empty cache is not a
\* result.
FreshResult == (w = "read" /\ how = "settled" /\ result.has) => result.cv >= 1

\* The fence never drops a publish computed for the touch's content: a
\* version-less publish for content 1 at the head of the server's messages
\* while the fence is out would be dropped, and a server that never
\* republishes then leaves the touch with no answer (#3484 review, docker).
NoFreshDropped == ~(Fence /\ fencing /\ pubs # << >> /\ Head(pubs).k = "pub"
                    /\ Head(pubs).dv = NONE /\ Head(pubs).cv >= 1)

\* #6230 (I2): a wait that settled hands touchFile no EMPTY answer computed
\* for older content. A finding for older content may settle it: findings
\* stand (I1), so FreshResult does not hold where Backlog is the only guard.
FreshClean == (w = "read" /\ how = "settled" /\ result.has /\ ~result.ne)
                  => result.cv >= 1

\* #6230 L2: an unattributed finding is listed but settles no wait, so a
\* settled finding was computed for the touch's content or newer.
FreshFinding == (w = "read" /\ how = "settled" /\ result.has /\ result.ne)
                  => result.cv >= 1

\* Witness: no wait settles on an empty answer. Violated where the fence's
\* reply lets a coalesced burst's one answer settle the touch.
NeverSettledClean == ~(w = "read" /\ how = "settled" /\ result.has /\ ~result.ne)

\* The same, including a wait that timed out and read whatever was cached.
FreshRead == (w = "read" /\ result.has) => result.cv >= 1

\* Sanity: a stale entry whose version is known is never cached after the send.
NoKnownStaleCached == (phase \in {"sent", "done"} /\ cache.has /\ docVerRec # NONE /\ ~Preserve)
                        => docVerRec >= cliVer
=============================================================================
