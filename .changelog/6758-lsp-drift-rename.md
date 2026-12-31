---
section: Changed
audience: internal
---

- **Document drift and file rename leave `LSPService`.** `clients/lsp/document-drift.ts` owns what each server holds against the disk. `clients/lsp/rename-file.ts` owns the rename sequence. The service shrinks from 5,842 to 5,103 code lines. The macOS checks also run for `clients/lsp/capability-detection.ts`, split out of the client in #6779. (refs #6758)
