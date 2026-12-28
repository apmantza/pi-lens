---
section: Fixed
audience: user
area: lsp
---

- **Changes in a dependency folder beside the project now reach the language server.** A change another program makes in an outside folder the server registered to watch is announced to that server, and the project's answer is not replayed from stale cached content. At most eight outside folders per client are walked within the shared 5,000-file and 1,024-directory budget; a folder pi-lens can check but could not (over budget, unreadable, malformed `baseUri`, or past the cap) leaves the project's files unconfirmed with one record per folder, while a folder pi-lens never checks by rule is recorded once and a change under it is not noticed. A user-settings folder is ignored without a record, a folder under the temp folder is walked, and files ignored by `.gitignore` and excluded directories are not announced. (refs #6637)
