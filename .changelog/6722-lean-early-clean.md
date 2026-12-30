---
section: Fixed
audience: user
area: lsp
---

- **A Lean write no longer reads clean before the file is checked.** `lake
  serve` publishes an empty set while it is still processing; pi-lens now waits
  for `$/lean/fileProgress` to report nothing processing, and reads unconfirmed
  otherwise. With `--lens-guard`, a late error from any language server is told
  once, not again at the next turn end. (refs #6722)
