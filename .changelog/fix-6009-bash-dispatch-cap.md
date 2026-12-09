---
section: Fixed
audience: user
area: blockers
---

- **A bash command that writes many files no longer returns one line per file.** The first 32 changed paths are analysed and one line names how many were not. Every changed path is still recorded, and the commit gate still checks the ones that were not analysed. The default delta read of `lens_diagnostics` does not list them; `mode=all` shows them as pending. (refs #6009)
