---
section: Fixed
audience: user
area: lsp
---

- **A new Go file no longer leaves a false "undefined" error.** The language server gopls is no longer sent `workspace/didCreateFiles`, after which it kept the error on files using the new one. It still gets the file-watcher event, and no longer adds a package line to an empty new file. (refs #6712)
