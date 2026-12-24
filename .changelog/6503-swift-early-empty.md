---
section: Fixed
audience: user
area: lsp
---

- **A broken Swift file is no longer reported clean too early.** In a Swift package, an empty
  answer from SourceKit-LSP right after it starts, or for a Swift file that just appeared, reads
  unconfirmed until the server says it is ready. A finding shows at once. A new file outside
  every target gets no such signal and may stay unconfirmed. (refs #6503)
