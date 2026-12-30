---
section: Fixed
audience: user
area: lsp
---

- **A Lean write no longer reads clean before the file is checked.** `lake
  serve` publishes an empty set while it is still processing; pi-lens now waits
  for `$/lean/fileProgress` to report nothing processing, and reads unconfirmed
  otherwise. (refs #6722)
