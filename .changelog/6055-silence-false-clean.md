---
section: Fixed
audience: user
area: lsp
---

- **A Markdown or Lua file that still holds its error no longer reads clean.** The marksman and lua-language-server servers publish nothing while a file's findings stay the same. An edit that kept the error, and `lsp_diagnostics` on such a file, read this silence as clean. Silence now reads clean only when the server has no finding left to withdraw for the file, the server was already running before the check, and it answers a liveness check. Otherwise the file reads unconfirmed. The first check on a server that pi-lens has just started now reads unconfirmed too, and a server launched from a user override never confirms clean from silence. (refs #6055)
