---
section: Fixed
audience: user
area: blockers
---

- **An older analysis no longer retires what a newer write holds.** A late clean verdict can no longer clear a pending neighbour error or a file's own blocker after a newer write aborts before analysis. (refs #5834)
