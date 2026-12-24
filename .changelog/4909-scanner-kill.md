---
section: Fixed
audience: user
area: host
---

- **A process scan that has already ended is never killed by its process id.** When the scan's time limit fired just after the scan had exited, pi-lens could signal an unrelated process that had since been given the same id. (refs #4909)
