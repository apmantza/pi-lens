---
section: Fixed
audience: user
area: lsp
---

- **A fixed Markdown or OCaml file no longer stays unconfirmed.** Until now pi-lens could
  send a language server the same text twice, for example after the first check
  of a new file. A server that answers both with one message, or not at all, then
  left the file without a confirmed result until its text changed. The second
  send no longer happens. (refs #6582)
