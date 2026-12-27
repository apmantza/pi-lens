---
section: Fixed
audience: user
area: lsp
---

- **Quiet-window work no longer recreates the LSP service after a session ends.** A late agent-settled task now reads only an existing service and writes no row into the ended session's logs. (refs #6662)
