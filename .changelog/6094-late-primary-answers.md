---
section: Fixed
audience: user
area: lsp
---

- **A language server that answers late is no longer ignored.** Errors it publishes after an edit now reach the next turn and block a commit, for every language server, including after an edit first read as clean. (refs #6094)
