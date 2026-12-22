---
section: Changed
audience: user
area: blockers
---

- **Session start no longer announces a routine log cleanup.** What it removed or rotated goes to `sessionstart.log`. An unusable retention or size variable still shows a warning. (refs #6488)
