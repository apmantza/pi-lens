---
section: Fixed
audience: user
area: lsp
---

- **A slow language server start no longer disables the server for the session.** A start that runs out of its time budget keeps a growing pause and retries with a slow-to-start notice, while crashes and failed starts still count toward the five-attempt limit. (refs #6638)
