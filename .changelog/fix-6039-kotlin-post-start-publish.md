---
section: Fixed
audience: user
area: lsp
---

- **Kotlin files created after the language server starts now receive diagnostics immediately.** `kotlin-language-server` treats a `workspace/didChangeWatchedFiles` `Created` notice for an unopened file as a temporary source file and then withholds `publishDiagnostics` on `didOpen`; pi-lens now skips that pre-open `Created` notice for Kotlin so post-start files publish normally. (refs #6039)
