---
section: Fixed
audience: user
area: lsp
---

- **Windows TypeScript re-checks now confirm clean and auxiliary gaps name the unconfirmed server.** `tsserver-sync.ts` now passes `file://` URIs to `typescript.tsserverRequest` so bundled `typescript-language-server` 5.3.0 resolves open Windows documents, and batch/directory LSP diagnostics name unconfirmed auxiliary servers instead of blaming a silent primary. (refs #5943)
