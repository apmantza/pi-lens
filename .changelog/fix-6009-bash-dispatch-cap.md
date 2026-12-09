---
section: Fixed
audience: user
area: blockers
---

- **A bash command that writes many files no longer returns one line per file.** The first 32 changed paths are analysed and one line names how many were not. Every changed path is still recorded, and one that was not analysed stays unconfirmed, never clean. (refs #6009)
