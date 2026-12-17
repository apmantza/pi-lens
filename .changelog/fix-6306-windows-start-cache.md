---
section: Fixed
audience: user
area: blockers
---

- **Windows hosts no longer keep disposed sessions' project roots in the instance registry.** The quit settle join queues the host-row removal at once instead of waiting for pending spawned-child row work to outlast the quit budget, so a disposed session's `instances.json` row is removed and the reaper stops reading stale roots. (refs #6306)
