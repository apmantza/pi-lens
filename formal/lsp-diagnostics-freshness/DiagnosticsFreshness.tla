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
    Backlog,         \* #6230 PUBLISH_VERSION: a version-less publication answers the
                     \* latest send only when the send backlog attributes it
                     \* (noteStoredPublication, diagnostic-evidence.ts): it brings the
                     \* backlog to zero, or the fence's reply proved the server read
                     \* every send (noteSendsRead). An empty answer it does not
                     \* attribute is no answer (readStoredAnswer); a finding stands.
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
(*   | "readThroughAtSend" (the send itself, not the fence's reply, marks *)
(*   every send read)                                                      *)

NONE == -1          \* "no version": undefined in the code

VARIABLES
    phase,      \* touch A: "start" | "based" | "sent" | "done"
    baseline,   \* A's per-path baseline (diagnosticsVersionForPath)
    cliVer,     \* documentVersions.get(path)
    cache,      \* pushDiagnostics entry: [has, cv (ghost), ne (non-empty)]
    docVerRec,  \* diagnosticDocVersions.get(path), or NONE
    stamp,      \* diagnosticsVersionsByPath.get(path), 0 when absent
    gctr,       \* the client-global diagnosticsVersion counter
    timer,      \* the handler's pending debounce entry: [on, cv, dv, ne, sw]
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
    pubC,       \* publications counted (stored or dropped), less those credited
    multi,      \* answerableSends.hashes held more than one content at the send
    unattr,     \* answerableSends.unattributed for the stored publication
    readThru,   \* answerableSends.readThrough: the fence replied after the last send
    unpub       \* OncePerRead: contents the server read and has not published for

vars == <<phase, baseline, cliVer, cache, docVerRec, stamp, gctr, timer,
          fencing, wire, srvVer, srvPrev, pubs, npubs, w, how, result,
          sentC, pubC, multi, unattr, readThru, unpub>>
backlogVars == <<sentC, pubC, multi, unattr, readThru, unpub>>

Empty == [has |-> FALSE, cv |-> NONE, ne |-> FALSE]
NoTimer == [on |-> FALSE, cv |-> NONE, dv |-> NONE, ne |-> FALSE, sw |-> 0]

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
    /\ pubC = IF PreOwed THEN 0 ELSE 1
    /\ multi = FALSE
    /\ unattr = FALSE
    /\ readThru = FALSE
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

\* #6230: the stored publication is unattributed (noteStoredPublication):
\* version-less, more than one content sent since the backlog was last zero,
\* something still owed after counting it, and no fence reply since the send.
\* `n` is the publication count with this one.
Unattributed(p, n) == Backlog /\ p.dv = NONE /\ multi /\ sentC - n > 0 /\ ~readThru

\* countPublication (#6230): a receipt counts against no send made after it
\* arrived. `sw` is the sends counted when it arrived (`sentWhenReceived`); the
\* cap bounds its own increment and never lowers a count already credited.
CountedAt(sw) == IF pubC + 1 <= sw THEN pubC + 1 ELSE IF pubC >= sw THEN pubC ELSE sw

\* The stored answer stands (readStoredAnswer): a finding always (I1); an
\* empty one unless PUBLISH_VERSION refuses it.
Stands(ne, un) == ne \/ ~un

\* Store + emit (client.ts, setupIncomingHandlers): cache the publish, record its version
\* (only when it carries one), bump the stamp, and run the waiter's
\* onDiagnostics synchronously: it (re)arms the quiet-window timer when fresh
\* and not stale; otherwise it returns and leaves an armed timer armed. With
\* Backlog an answer that does not stand disarms it: the code's quiet timer
\* re-checks the stored answer when it fires (`answerStored`). A fence reply
\* since the send settles the backlog (`presumedLost` takes what is owed).
Store(p, sw) ==
    LET rec == IF p.dv # NONE THEN p.dv ELSE docVerRec
        st  == gctr + 1
        un  == Unattributed(p, CountedAt(sw))
        ok  == FreshAt(st) /\ ~StaleAt(rec) /\ Stands(p.ne, un)
    IN /\ cache' = [has |-> TRUE, cv |-> p.cv, ne |-> p.ne]
       /\ docVerRec' = rec
       /\ gctr' = st
       /\ stamp' = st
       /\ w' = IF w \in {"listen", "armed"} /\ ok THEN "armed"
                ELSE IF Backlog /\ w = "armed" THEN "listen" ELSE w
       /\ unattr' = un
       /\ pubC' = IF Backlog /\ p.dv = NONE /\ readThru THEN sentC ELSE CountedAt(sw)
       /\ readThru' = IF p.dv = NONE THEN FALSE ELSE readThru

\* A publication answered a send but is not stored (superseded, fence-dropped,
\* or a pending receipt replaced or cleared): it still counts, capped at the
\* sends counted when it arrived.
Count(sw) == pubC' = CountedAt(sw)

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
    \* noteAnswerableSend: the hashes start over when nothing was owed; a
    \* pending receipt the clear cancels still counts (dropPendingReceipt).
    /\ sentC' = sentC + 1
    /\ multi' = (sentC - pubC > 0)
    /\ readThru' = (Mutant = "readThroughAtSend")
    /\ pubC' = IF ~(Preserve \/ Mutant = "noClear") /\ timer.on
                 THEN CountedAt(timer.sw) ELSE pubC
    /\ UNCHANGED <<unattr, unpub>>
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

\* storedAnswerSettles (client.ts, #6013): a non-empty stored answer, or an
\* empty one whose publish named a version (diagnosticDocVersions has the
\* path) for a wait that sent a version (`minVersion`, so MinV # NONE). An
\* unversioned empty answer cannot say which content it is for, and a wait
\* with no baseline cannot say the version is the current one's (a dependency
\* change does not move it; `DependencyAnswer.tla`, mutant "versionClause").
StoredAnswer == cache.has /\ (cache.ne \/ (MinV # NONE /\ docVerRec # NONE /\ ~unattr))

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
    /\ UNCHANGED <<sentC, pubC, multi, unattr, readThru>>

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
    /\ UNCHANGED <<sentC, pubC, multi, unattr, readThru>>

-----------------------------------------------------------------------------
\* The publishDiagnostics handler (client.ts).

ClientReceive ==
    /\ pubs # << >>
    /\ pubs' = Tail(pubs)
    /\ LET p == Head(pubs) IN
       IF p.k = "fenceReply"
         THEN /\ fencing' = FALSE
              /\ UNCHANGED <<cache, docVerRec, stamp, gctr, timer, w, pubC, unattr>>
              \* #6230 noteSendsRead: the server has read every send.
              /\ readThru' = Backlog
       ELSE IF Fence /\ fencing /\ p.dv = NONE
         THEN /\ UNCHANGED <<fencing, cache, docVerRec, stamp, gctr, timer, w,
                             unattr, readThru>>   \* fix: dropped
              /\ Count(sentC)
       ELSE IF SeedFirstPush /\ ~cache.has
         THEN /\ IF Superseded(p.dv)
                   THEN /\ UNCHANGED <<cache, docVerRec, stamp, gctr, w, unattr, readThru>>
                        /\ Count(sentC)
                   ELSE Store(p, sentC)
              /\ UNCHANGED <<fencing, timer>>
         ELSE /\ timer' = [on |-> TRUE, cv |-> p.cv, dv |-> p.dv, ne |-> p.ne,
                            sw |-> sentC]
              /\ UNCHANGED <<fencing, cache, docVerRec, stamp, gctr, w, unattr, readThru>>
              \* a replaced pending receipt still counts (dropPendingReceipt)
              /\ pubC' = IF timer.on THEN CountedAt(timer.sw) ELSE pubC
    /\ UNCHANGED <<phase, baseline, cliVer, wire, srvVer, srvPrev, npubs, how, result>>
    /\ UNCHANGED <<sentC, multi, unpub>>

\* The handler's debounce timer fires and re-checks isSupersededPush.
TimerFire ==
    /\ timer.on
    /\ timer' = NoTimer
    /\ IF Superseded(timer.dv)
         THEN /\ UNCHANGED <<cache, docVerRec, stamp, gctr, w, unattr, readThru>>
              /\ Count(timer.sw)
         ELSE Store(timer, timer.sw)
    /\ UNCHANGED <<phase, baseline, cliVer, fencing, wire, srvVer, srvPrev, pubs,
                   npubs, how, result>>
    /\ UNCHANGED <<sentC, multi, unpub>>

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

\* Witness: no wait settles on an empty answer. Violated where the fence's
\* reply lets a coalesced burst's one answer settle the touch.
NeverSettledClean == ~(w = "read" /\ how = "settled" /\ result.has /\ ~result.ne)

\* The same, including a wait that timed out and read whatever was cached.
FreshRead == (w = "read" /\ result.has) => result.cv >= 1

\* Sanity: a stale entry whose version is known is never cached after the send.
NoKnownStaleCached == (phase \in {"sent", "done"} /\ cache.has /\ docVerRec # NONE /\ ~Preserve)
                        => docVerRec >= cliVer
=============================================================================
