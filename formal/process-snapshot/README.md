# Process snapshot acquisition (#6358)

Models the shared acquisition owner in `clients/process-snapshot.ts`: one
observation generation at a time, concurrent joins, a fresh signal check that
never reuses a ready snapshot, caller abort leaving siblings alive, timeout
without publishing a snapshot, and bounded waiters. `AsBuilt.cfg` passes the
generation, publication and bound invariants.
The terminal `failed` and capped `ready` states stop the search, so the config
turns off TLC's deadlock check. The expected next configuration under
`MaxGen` can always launch, so a deadlock in an intermediate state is not
expected either.
