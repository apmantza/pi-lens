---
section: Fixed
audience: user
area: host
---

- **Pi quit now joins pending registry writes.** The exit listener removes the host row after server cleanup, using the remaining quit budget without spawning a process. (refs #6081)
