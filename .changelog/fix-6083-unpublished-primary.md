---
section: Fixed
audience: user
area: lsp
---

- **A language server that has not published no longer reads as clean.** A full workspace sweep now reports such a file as unconfirmed instead of confirming it clean, and its empty answer is no longer replayed from the cache. (refs #6083)
