---
section: Fixed
audience: user
area: lsp
---

- **A C, C++ or Python file now shows the error a change to its dependency causes.** When pi-lens resyncs an open file changed outside pi, it now sends a save to servers that declare saves, so clangd and Pyrefly re-check the files that import it. After an announced header edit, clangd's answer for the including file is no longer read as timed out. (refs #4535)
