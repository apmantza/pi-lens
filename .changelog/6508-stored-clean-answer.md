---
section: Fixed
audience: user
area: lsp
---

- **A repeat check of an unchanged clean file now answers from the stored result.** The wait counts from the last change pi-lens told the language server about, not from the new check. Before it answers, pi-lens checks whether another program changed a file the server has open. A second check of a clean Go, C++, CUE, Markdown or Lua file took 8 seconds each time and now takes a few milliseconds once that time has passed. When two pi-lens steps are about to send the same new text, the later one no longer repeats it, so CUE no longer reads as unconfirmed. (refs #6508)
