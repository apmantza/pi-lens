------------------------ MODULE IpcEndpointIdentity ------------------------
EXTENDS Naturals

\* Owners are the identities a name is derived from (a workspace hash, or a
\* pid). Servers are the processes that bind (#5986): several servers on one
\* project derive the same workspace name. A listener is <<owner, server>>; a
\* server in `dead` was SIGKILLed and left its file, which no dial answers.
\* With GuardLiveOwner a workspace name's reclaim is three steps (#5995 F1):
\* Probe (a dial proves the name dead), Unlink, then Listen. GuardClaimLock
\* runs the three under one cross-process lock; without it two servers that
\* both probed one dead file both unlink and both bind. LockRefused are the
\* servers whose lock the filesystem refuses (EACCES, EROFS): they claim
\* without it, so they only listen on a free name (#5995 r4).
CONSTANTS Owners, Servers, GuardWorkspaceBind, GuardClients, GuardLiveOwner,
          GuardClaimLock, LockRefused

ASSUME LockRefused \subseteq Servers

Families == {"workspace", "pid"}
Names == Families \X (Owners \cup {"shared"})
Name(owner, family, keeps) == <<family, IF keeps THEN owner ELSE "shared">>

VARIABLES listeners, dead, replaced, stolen, answers, pc, target, lock
vars == <<listeners, dead, replaced, stolen, answers, pc, target, lock>>
claimVars == <<pc, target, lock>>
NoServer == "none"

\* No listener, as a tuple: TLC cannot compare a tuple with a string.
None == <<"none", "none">>
Holder(name) == listeners[name]
Live(name) == Holder(name) # None /\ Holder(name)[2] \notin dead

Init ==
    /\ listeners = [name \in Names |-> None]
    /\ dead = {}
    /\ replaced = FALSE
    /\ stolen = FALSE
    /\ answers = {}
    /\ pc = [server \in Servers |-> "idle"]
    /\ target = [server \in Servers |-> NoServer]
    /\ lock = NoServer

\* An atomic bind: every pid name, a refused or shared workspace name, and
\* before #5986 (no GuardLiveOwner) a workspace name over whatever held it.
\* With GuardLiveOwner a keeping workspace name is claimed by Probe, Unlink
\* and Listen below.
Bind(owner, server, family, keeps) ==
    LET name == Name(owner, family, keeps) IN
    /\ server \notin dead
    /\ (~GuardWorkspaceBind \/ family = "pid" \/ keeps)
    /\ (family = "workspace" \/ keeps \/ Holder(name) = None)
    /\ ~(GuardLiveOwner /\ family = "workspace" /\ keeps)
    /\ replaced' = (replaced \/
        (Holder(name) # None /\ Holder(name)[1] # owner))
    /\ stolen' = (stolen \/
        (family = "workspace" /\ Live(name) /\ Holder(name)[2] # server))
    /\ listeners' = [listeners EXCEPT ![name] = <<owner, server>>]
    /\ UNCHANGED <<dead, answers, pc, target, lock>>

WName(owner) == Name(owner, "workspace", TRUE)

\* A free name: the first listen binds (the kernel bind is atomic). A
\* server whose lock is refused does not wait for it.
ListenFree(owner, server) ==
    LET name == WName(owner) IN
    /\ GuardLiveOwner
    /\ server \notin dead
    /\ pc[server] = "idle"
    /\ (~GuardClaimLock \/ server \in LockRefused \/ lock = NoServer)
    /\ Holder(name) = None
    /\ listeners' = [listeners EXCEPT ![name] = <<owner, server>>]
    /\ UNCHANGED <<dead, replaced, stolen, answers, pc, target, lock>>

\* #5986: the first listen failed EADDRINUSE and the dial found nobody
\* answering (a live answer keeps the name and changes nothing, so it is no
\* step). The code's dial is stricter (an inconclusive dial keeps the name
\* too), which only removes steps. Without the lock a server never probes:
\* its taken name stays unavailable (#5995 r4).
Probe(owner, server) ==
    /\ GuardLiveOwner
    /\ server \notin dead
    /\ pc[server] = "idle"
    /\ server \notin LockRefused
    /\ (~GuardClaimLock \/ server \in LockRefused \/ lock = NoServer)
    /\ Holder(WName(owner)) # None
    /\ ~Live(WName(owner))
    /\ pc' = [pc EXCEPT ![server] = "unlink"]
    /\ target' = [target EXCEPT ![server] = owner]
    /\ lock' = IF GuardClaimLock /\ server \notin LockRefused
                 THEN server ELSE lock
    /\ UNCHANGED <<listeners, dead, replaced, stolen, answers>>

\* The unlink removes whatever file is at the name now, which without the
\* lock may be another server's live socket bound since this one's Probe.
Unlink(server) ==
    LET name == WName(target[server]) IN
    /\ server \notin dead
    /\ pc[server] = "unlink"
    /\ stolen' = (stolen \/ (Live(name) /\ Holder(name)[2] # server))
    /\ listeners' = [listeners EXCEPT ![name] = None]
    /\ pc' = [pc EXCEPT ![server] = "listen"]
    /\ UNCHANGED <<dead, replaced, answers, target, lock>>

\* The kernel bind is atomic: a taken name fails EADDRINUSE.
Listen(server) ==
    LET name == WName(target[server]) IN
    /\ server \notin dead
    /\ pc[server] = "listen"
    /\ listeners' = IF Holder(name) = None
                      THEN [listeners EXCEPT ![name] = <<target[server], server>>]
                      ELSE listeners
    /\ pc' = [pc EXCEPT ![server] = "idle"]
    /\ target' = [target EXCEPT ![server] = NoServer]
    /\ lock' = IF lock = server THEN NoServer ELSE lock
    /\ UNCHANGED <<dead, replaced, stolen, answers>>

\* SIGKILL: no exit handler runs, so the file stays and nothing answers.
\* Another server stays live: it stands for the next start on the project.
Kill(server) ==
    /\ server \notin dead
    /\ \E other \in Servers \ dead : other # server
    /\ dead' = dead \cup {server}
    \* A dead holder's lock generation is taken over (its pid is dead).
    /\ lock' = IF lock = server THEN NoServer ELSE lock
    /\ UNCHANGED <<listeners, replaced, stolen, answers, pc, target>>

Dial(owner, family, keeps) ==
    LET name == Name(owner, family, keeps) IN
    /\ (~GuardClients \/ keeps)
    /\ Live(name)
    /\ answers' = answers \cup {<<owner, Holder(name)[1]>>}
    /\ UNCHANGED <<listeners, dead, replaced, stolen, pc, target, lock>>

Next ==
    \/ \E owner \in Owners, server \in Servers, family \in Families,
          keeps \in BOOLEAN :
        Bind(owner, server, family, keeps)
    \/ \E owner \in Owners, server \in Servers :
        Probe(owner, server) \/ ListenFree(owner, server)
    \/ \E server \in Servers : Unlink(server) \/ Listen(server)
    \/ \E server \in Servers : Kill(server)
    \/ \E owner \in Owners, family \in Families, keeps \in BOOLEAN :
        Dial(owner, family, keeps)

TypeOK ==
    /\ listeners \in [Names -> ((Owners \X Servers) \cup {None})]
    /\ dead \subseteq Servers
    /\ replaced \in BOOLEAN
    /\ stolen \in BOOLEAN
    /\ answers \subseteq Owners \X Owners
    /\ pc \in [Servers -> {"idle", "unlink", "listen"}]
    /\ target \in [Servers -> Owners \cup {NoServer}]
    /\ lock \in Servers \cup {NoServer}

NoForeignReplacement == ~replaced
NoForeignAnswer == \A answer \in answers : answer[1] = answer[2]
\* #5986: no server replaces or unlinks another server's live workspace
\* listener (#5995 F1: the unlink of a reclaim that lost the race).
NoLiveSteal == ~stolen
\* A keeping name nobody answers on (free, or a killed server's file) can be
\* claimed by any live server not mid-claim while the lock is free, and its
\* owner's dial reaches a live listener. A server whose lock is refused can
\* claim only a free name.
ClaimStart(owner, server, family) ==
    \/ Bind(owner, server, family, TRUE)
    \/ (family = "workspace" /\
        (Probe(owner, server) \/ ListenFree(owner, server)))
KeepingNamesUsable ==
    \A owner \in Owners, server \in Servers \ dead, family \in Families :
        LET name == Name(owner, family, TRUE) IN
        /\ ((~Live(name) /\ pc[server] = "idle" /\ lock = NoServer
             /\ (server \notin LockRefused \/ family = "pid"
                 \/ Holder(name) = None)) =>
            ENABLED ClaimStart(owner, server, family))
        /\ ((Live(name) /\ Holder(name)[1] = owner) =>
            ENABLED Dial(owner, family, TRUE))

Spec == Init /\ [][Next]_vars
=============================================================================
