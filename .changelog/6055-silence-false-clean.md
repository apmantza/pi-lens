---
section: Fixed
audience: user
area: lsp
---

- **A Markdown or Lua file that still holds its error no longer reads clean.** The marksman and lua-language-server servers publish nothing while a file's findings stay the same, and an edit that kept the error, or `lsp_diagnostics` on such a file, read that silence as clean. Silence now reads clean only when the server has no finding left to withdraw, was running before the check, and answers a liveness check within 1.5 s (an idle lua-language-server takes up to about 1.1 s). Otherwise the file reads unconfirmed, as does the first check on a server pi-lens has just started and any server launched from a user override. (refs #6055)
