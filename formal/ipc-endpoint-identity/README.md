# IPC endpoint identity

Model the bind and dial admission added for #5488's reproduced shared-name
collision, and the live-owner bind added for #5986. The name function
abstracts the byte cut: a name either keeps its owner token or collapses to a
shared name. Runtime boundary tests pin the 108/104-byte arithmetic. This
model does not cover framing, timeouts, or MCP session resets.

| Family | Owner token | Bind | Dial |
| --- | --- | --- | --- |
| Workspace | Kept | Allowed unless a live listener holds it | Allowed |
| Workspace | Lost | Refused before unlink | Refused |
| PID | Kept | Allowed | Allowed |
| PID | Lost | Allowed only while the name is free | Refused |

The PID row preserves the opt-in warm-attach behavior: its stale-unlink guard
refuses a shared name, so a second listener fails rather than replacing the
first. The server's workspace gate protects both unlink and bind. The client
gate covers diagnostics, code actions, analyze, and turn-end.

`Owners` are the identities a name derives from; `Servers` are the processes
that bind (#5986). Every MCP server on one project derives the same workspace
name, so two servers can hold one owner. `Kill` is a SIGKILL: the file stays
and no dial answers it. With `GuardLiveOwner` a keeping workspace name is
claimed in steps, as the code does: `ListenFree` binds a free name;
otherwise `Probe` (the listen failed and a dial found nobody answering),
`Unlink`, then `Listen`, where a taken name fails as the kernel bind does. A
dial that cannot tell keeps the name in the code, which only removes steps.
`GuardClaimLock` runs the three steps under one cross-process lock (#5995
F1); a killed holder's lock is taken over.

`Fixed.cfg` checks that no bind replaces another owner, no dial reaches
another owner, no server replaces or unlinks another server's live workspace
listener (`NoLiveSteal`), and a name nobody answers on stays claimable by
every live server while the lock is free (`KeepingNamesUsable`, the stale
reclaim). `FixedClaimRace.cfg` checks the same with three servers, so two
can race a killed one's file. `PreFixServer.cfg` removes workspace admission
and reproduces replacement. `PreFixClients.cfg` removes client admission and
reproduces a cross-session answer through a shared PID name.
`PreFixLiveOwner.cfg` removes the live-owner check and reproduces #5986: a
second server on one project replaces the first server's live listener.
`PreFixClaimRace.cfg` removes the lock and reproduces the r1 race: two
servers probe a killed server's file, one unlinks it and binds, and the
other's unlink removes that live socket.

Not modelled: a server that keeps the name never claims it later, when the
holder exits (a known gap, filed apart from #5995). The exit cleanup unlinks
the name only while it is the file the server bound; the runtime test
`a server's clean exit leaves a socket file it did not bind` covers it.

## Local cost measurement

Run on December 9, 2026, with TLC 2.19, one worker, and an isolated metadir
per config. The command shape, from this model directory:

```text
time --format 'TLC elapsed: %e s' java -Djava.io.tmpdir=<metadir> -XX:+UseParallelGC -cp ../../.cache/tla2tools.jar tlc2.TLC -workers 1 -metadir <metadir> -config <config> IpcEndpointIdentity
```

Raw output excerpts, used by `local-5986` in `scripts/tla-model-costs.json`:

```text
Fixed.cfg
Model checking completed. No error has been found.
80115 states generated, 8415 distinct states found, 0 states left on queue.
TLC elapsed: 1.00 s

FixedClaimRace.cfg
Model checking completed. No error has been found.
16213 states generated, 2692 distinct states found, 0 states left on queue.
TLC elapsed: 0.72 s

PreFixClaimRace.cfg
Error: Invariant NoLiveSteal is violated.
15006 states generated, 2585 distinct states found, 851 states left on queue.
TLC elapsed: 0.72 s

PreFixLiveOwner.cfg
Error: Invariant NoLiveSteal is violated.
56 states generated, 22 distinct states found, 17 states left on queue.
TLC elapsed: 0.58 s

PreFixServer.cfg
Error: Invariant NoForeignReplacement is violated.
49 states generated, 20 distinct states found, 17 states left on queue.
TLC elapsed: 0.60 s

PreFixClients.cfg
Error: Invariant NoForeignAnswer is violated.
51 states generated, 27 distinct states found, 24 states left on queue.
TLC elapsed: 0.60 s
```
