---
section: Changed
audience: user
area: host
---

- **Session startup no longer primes the global-bin cache unconditionally.** Session start no longer runs the eager manager finder and global prefix inventory; the first real fallback lookup resolves those directories on demand, though LSP pre-warm may still trigger that discovery. (refs #6358)
