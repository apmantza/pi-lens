---
section: Fixed
audience: user
area: tools
---

- **A full diagnostics report keeps findings it did not check again.** `lens_diagnostics mode=full` no longer deletes stored findings from servers its sweep does not ask, such as fallow, and names them as not checked again. A truncated project scan no longer reads clean. (refs #6536)
