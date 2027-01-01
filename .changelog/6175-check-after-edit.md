---
section: Fixed
audience: user
area: lsp
---

- **A check just after an edit now answers sooner.** When the language server
  has already answered clean, `lsp_diagnostics` waits that server's own time
  after the last change, not the whole wait of the call. A finding the server
  publishes later than that shows on the next check of the file. (refs #6175)
