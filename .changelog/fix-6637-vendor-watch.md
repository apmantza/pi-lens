---
section: Fixed
audience: user
area: lsp
---

- **Changes in watched dependency folders now reach the language server.** A file changed outside the editor under a folder a server asked to watch, such as `vendor`, is announced to that server so its diagnostics stay current. A watched folder outside the project reads unconfirmed, and an ordinary project keeps its confirmed answer. (refs #6637)
