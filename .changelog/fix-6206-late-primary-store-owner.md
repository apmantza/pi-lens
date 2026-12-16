---
section: Fixed
audience: user
area: lsp
---

- **A delivered late Rust error stops blocking commits once the server reports clean.** Once a late primary error had been delivered as a blocker, a later clean check of the same bytes (for example after the fix landed in another file) found nothing to release, so the commit gate kept blocking until the file was edited again. The next commit attempt or turn end now reads the clean answer and releases it. (refs #6206)
