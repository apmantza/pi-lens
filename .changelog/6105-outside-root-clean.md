---
section: Fixed
audience: user
area: lsp
---
- **A file in another worktree no longer reads "clean" when nothing checked it.** When a shell command changed a file in a linked worktree outside the session's project, no language server was asked about it, and pi-lens still told the agent the file was clean. It now says that the file is outside the project and was not checked, and it keeps any problem it had already reported there. A file whose language server gives no diagnostics at all is no longer called clean either. (refs #6105)
