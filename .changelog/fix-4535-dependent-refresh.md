---
section: Fixed
audience: user
area: lsp
---

- **A C or Python file now shows errors caused by a change to its imports.** When pi-lens resyncs an open file that changed outside pi (the drift heartbeat, a HEAD move, a bash rewrite or a settled sweep), it now sends a save to servers that declare saves. clangd and Pyrefly re-check the files that import it only on a save. A saved edit of an open header also stops `lsp_diagnostics` from serving the including file's cached clean answer, and no longer re-sends that file's unchanged text, which had made clangd's answer read as timed out. (refs #4535)
