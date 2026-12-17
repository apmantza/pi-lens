---
section: Fixed
audience: user
area: lsp
---

- **A language server that has not published no longer reads as clean.** A full workspace sweep now reports such a file as unconfirmed instead of confirming it clean, and its empty answer is no longer replayed from the cache; a warm-attached result names that cause, and a cache written by the previous version is re-checked once. (refs #6083)
