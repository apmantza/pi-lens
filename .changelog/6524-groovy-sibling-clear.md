---
section: Fixed
audience: user
area: lsp
---

- **A broken Groovy file is no longer reported as clean after another file is checked.** The Groovy language server clears the errors of every other file when one file changes, fixed or not. pi-lens now keeps such an error and asks the server about the file again at its next check, so an error that another file's fix removed goes away then. It also no longer sends the file notice that made the server clear an error it had just reported. (refs #6524)
