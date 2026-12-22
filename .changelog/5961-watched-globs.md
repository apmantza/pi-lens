---
section: Fixed
audience: user
area: lsp
---

- **Gleam answers for a fix made right after a file opens.** Pi-lens no longer tells a language server that a file it just sent has changed when the server's file watchers do not name such a file; new, deleted and outside changes are sent as before. (refs #5961)
