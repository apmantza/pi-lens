---
section: Fixed
audience: user
area: tools
---

- **A full diagnostics report keeps findings it did not check again.** `lens_diagnostics mode=full` and `source=lsp` no longer delete stored findings from servers they do not ask, such as fallow. The full report names them as not checked again, and a changed file's row reads stale. A truncated project scan no longer reads clean. (refs #6536)
