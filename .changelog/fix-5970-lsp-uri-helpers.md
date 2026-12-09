---
section: Fixed
audience: user
area: lsp
---

- **A Windows file that two language servers spell differently is now listed once.** `lsp_navigation` workspace symbols compare files by path, so `file:///c%3A/...` and `file:///C:/...` name one file instead of two results, and structured output drops its local fallback location when a server location names the same file. (refs #5970)
