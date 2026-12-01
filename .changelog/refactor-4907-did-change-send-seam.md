---
section: Changed
audience: internal
---

- The two copies of the LSP client's didChange send (send fenced, mirror the sent bytes only once the notification left, then send the save the entry carries) are now one function, `sendDocumentChange` in `clients/lsp/client.ts`, with a test that drives both callers through it. (refs #4907)
