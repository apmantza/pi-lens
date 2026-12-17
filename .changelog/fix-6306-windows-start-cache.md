---
section: Fixed
audience: user
area: blockers
---

- **Windows hosts no longer keep disposed sessions' project roots in the instance registry.** The quit settle join queues the host-row removal at once when no owned command can still leave a held process group, and otherwise drains and re-checks held groups before removing, so a live command whose leader exits during the join keeps its recovery row for the next session's reaper. (refs #6306)
