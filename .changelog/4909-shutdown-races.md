---
section: Fixed
audience: user
area: host
---

- **Shutdown log flushes and process-group kills no longer race an exit.** A log flush now waits for a row it accepted while the drain was finishing, and a process group whose members exit during the ownership check now reads as empty instead of foreign. (refs #4909)
