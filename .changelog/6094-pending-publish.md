---
section: Fixed
audience: user
area: lsp
---

- **An error that has just arrived is no longer left out of a check.** A language server that also answers on request could end the check with that answer while the error it had just sent was still being stored. The check now waits that short moment. (refs #6094)
