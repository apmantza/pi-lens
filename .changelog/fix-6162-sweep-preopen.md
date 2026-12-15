---
section: Fixed
audience: user
area: lsp
---

- **A full sweep now keeps findings a warm server already published.** The sweep pre-open pass no longer re-sends unchanged bytes to an open document, which cleared the cached answer on servers that do not republish unchanged text. (refs #6162)
