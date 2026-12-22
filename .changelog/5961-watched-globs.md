---
section: Fixed
audience: user
area: lsp
---

- **Language servers now get only the file events they asked to watch.** A server that registered file watchers is sent matching changes only, so Gleam no longer loses its project state and reports no answer for a fix made right after a file opened. (refs #5961)
