---
section: Fixed
audience: user
area: lsp
---

- **A slow language server no longer hides errors in importing files.** When it
  ran out of time once, pi-lens asked it nothing about the next
  edit and still waited. It now asks again for the new text, gives each question
  its whole time, and does not wait when it asked nothing. (refs #6627)
