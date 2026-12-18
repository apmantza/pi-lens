---
section: Fixed
audience: user
area: lsp
---

- **UTF-8 servers' code action and rename edits now apply.** A versioned workspace edit from a server that negotiated UTF-8 position encoding passed the client's preflight after the open document's version was supplied to normalization. (refs #6351)
