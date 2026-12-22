---
section: Changed
audience: user
area: blockers
---

- **Session start no longer announces a routine log cleanup.** What it removed or rotated goes to `sessionstart.log`. An unusable retention or size variable still shows a warning, and that warning carries the report. (refs #6488)
