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
and no dial answers it. The server binds a held workspace name only when no
live listener holds it (`GuardLiveOwner`); the code learns that from a dial,
and a dial that cannot tell keeps the name, which only removes `Bind` steps.

`Fixed.cfg` checks that no bind replaces another owner, no dial reaches
another owner, no server replaces another server's live workspace listener
(`NoLiveSteal`), and a name nobody answers on stays bindable by every live
server (`KeepingNamesUsable`, the stale reclaim). `PreFixServer.cfg` removes
workspace admission and reproduces replacement. `PreFixClients.cfg` removes
client admission and reproduces a cross-session answer through a shared PID
name. `PreFixLiveOwner.cfg` removes the live-owner check and reproduces #5986:
a second server on one project replaces the first server's live listener.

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
77555 states generated, 4335 distinct states found, 0 states left on queue.
TLC elapsed: 1.21 s

PreFixServer.cfg
Error: Invariant NoForeignReplacement is violated.
2461 states generated, 252 distinct states found, 219 states left on queue.
TLC elapsed: 0.75 s

PreFixClients.cfg
Error: Invariant NoForeignAnswer is violated.
103 states generated, 27 distinct states found, 24 states left on queue.
TLC elapsed: 0.79 s

PreFixLiveOwner.cfg
Error: Invariant NoLiveSteal is violated.
130 states generated, 22 distinct states found, 17 states left on queue.
TLC elapsed: 0.73 s
```
