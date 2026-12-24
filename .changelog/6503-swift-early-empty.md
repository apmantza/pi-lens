---
section: Fixed
audience: user
area: lsp
---

- **A broken Swift file is no longer reported clean too early.** In a Swift package, an empty
  answer from SourceKit-LSP right after it starts, or right after a new Swift file appears, reads
  unconfirmed until the server says it is ready. A finding shows at once. If the server never says
  so, the file stays unconfirmed. (refs #6503)
