---
section: Fixed
audience: user
area: lsp
---

- **A malformed entry in the instance registry no longer breaks it.** A `null`
  or non-object row in `instances.json` made every registry update fail, and a
  clean exit ended with code 1. Such rows are now skipped and recorded once.
  (refs #4907)
