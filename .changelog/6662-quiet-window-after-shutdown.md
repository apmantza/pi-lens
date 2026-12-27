---
section: Fixed
audience: user
area: lsp
---

- **A late quiet window no longer recreates the LSP service after shutdown.** The cascade reconcile task and the plain status and open-doc readers now read only an existing service. (refs #6662)
