---
section: Fixed
audience: internal
---

- **LSP conformance `nights` counts UTC capture days, not probe runs.** Several runs on one day keep the count, a missing day or an unreadable previous date restarts it, and `MATRIX_SCHEMA` rises to 24 so run counts are not added to. (refs #6247, #6175)
