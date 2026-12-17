---
section: Fixed
audience: user
area: blockers
---

- **Windows hosts no longer keep disposed sessions' project roots in the instance registry.** Every module evaluation shares the process's start-time identity, so a disposed session's `instances.json` row is removed on any evaluation and the reaper stops reading stale roots. (refs #6306)
