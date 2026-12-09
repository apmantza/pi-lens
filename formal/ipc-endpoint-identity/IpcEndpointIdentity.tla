------------------------ MODULE IpcEndpointIdentity ------------------------
EXTENDS Naturals

\* Owners are the identities a name is derived from (a workspace hash, or a
\* pid). Servers are the processes that bind (#5986): several servers on one
\* project derive the same workspace name. A listener is <<owner, server>>; a
\* server in `dead` was SIGKILLed and left its file, which no dial answers.
CONSTANTS Owners, Servers, GuardWorkspaceBind, GuardClients, GuardLiveOwner

Families == {"workspace", "pid"}
Names == Families \X (Owners \cup {"shared"})
Name(owner, family, keeps) == <<family, IF keeps THEN owner ELSE "shared">>

VARIABLES listeners, dead, replaced, stolen, answers
vars == <<listeners, dead, replaced, stolen, answers>>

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

\* #5986: a workspace bind over a held name needs a dial that proves nobody
\* answers there. The code's dial is stricter (an inconclusive dial keeps the
\* name too), which only removes Bind steps.
Bind(owner, server, family, keeps) ==
    LET name == Name(owner, family, keeps) IN
    /\ server \notin dead
    /\ (~GuardWorkspaceBind \/ family = "pid" \/ keeps)
    /\ (family = "workspace" \/ keeps \/ Holder(name) = None)
    /\ (~GuardLiveOwner \/ family = "pid" \/ ~Live(name))
    /\ replaced' = (replaced \/
        (Holder(name) # None /\ Holder(name)[1] # owner))
    /\ stolen' = (stolen \/
        (family = "workspace" /\ Live(name) /\ Holder(name)[2] # server))
    /\ listeners' = [listeners EXCEPT ![name] = <<owner, server>>]
    /\ UNCHANGED <<dead, answers>>

\* SIGKILL: no exit handler runs, so the file stays and nothing answers.
\* Another server stays live: it stands for the next start on the project.
Kill(server) ==
    /\ server \notin dead
    /\ \E other \in Servers \ dead : other # server
    /\ dead' = dead \cup {server}
    /\ UNCHANGED <<listeners, replaced, stolen, answers>>

Dial(owner, family, keeps) ==
    LET name == Name(owner, family, keeps) IN
    /\ (~GuardClients \/ keeps)
    /\ Live(name)
    /\ answers' = answers \cup {<<owner, Holder(name)[1]>>}
    /\ UNCHANGED <<listeners, dead, replaced, stolen>>

Next ==
    \/ \E owner \in Owners, server \in Servers, family \in Families,
          keeps \in BOOLEAN :
        Bind(owner, server, family, keeps)
    \/ \E server \in Servers : Kill(server)
    \/ \E owner \in Owners, family \in Families, keeps \in BOOLEAN :
        Dial(owner, family, keeps)

TypeOK ==
    /\ listeners \in [Names -> ((Owners \X Servers) \cup {None})]
    /\ dead \subseteq Servers
    /\ replaced \in BOOLEAN
    /\ stolen \in BOOLEAN
    /\ answers \subseteq Owners \X Owners

NoForeignReplacement == ~replaced
NoForeignAnswer == \A answer \in answers : answer[1] = answer[2]
\* #5986: no server replaces another server's live workspace listener.
NoLiveSteal == ~stolen
\* A keeping name nobody answers on (free, or a killed server's file) can be
\* bound by any live server, and its owner's dial reaches a live listener.
KeepingNamesUsable ==
    \A owner \in Owners, server \in Servers \ dead, family \in Families :
        LET name == Name(owner, family, TRUE) IN
        /\ (~Live(name) => ENABLED Bind(owner, server, family, TRUE))
        /\ ((Live(name) /\ Holder(name)[1] = owner) =>
            ENABLED Dial(owner, family, TRUE))

Spec == Init /\ [][Next]_vars
=============================================================================
