---
section: Fixed
audience: user
area: lsp
---

- **Changes in a dependency folder beside the project now reach the language server.** A change another program makes in an outside folder the server registered to watch is announced to that server, and the project's answer is not replayed from stale cached content. At most eight outside folders per client are walked within the shared 5,000-file and 1,024-directory budget; a refused, unreadable or over-budget folder leaves the project's files unconfirmed with one record per folder, and user-settings folders are ignored. (refs #6637)
