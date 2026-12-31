---
section: Changed
audience: internal
---

- **One module owns what a language server was told about changed files.** `clients/lsp/file-changes.ts` holds the five records and sends the file events. `LSPService` calls it and shrinks from 6,686 to 5,842 code lines. (refs #6758)
