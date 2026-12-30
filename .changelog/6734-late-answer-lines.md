---
section: Fixed
audience: user
area: blockers
---

- **Late checker errors are no longer lost around quick edits.** A second edit
  made while the first one's check still ran dropped the first edit's lines, an
  outside change that only moved spaces kept old lines, and a late error on a
  file whose earlier record was outdated was not shown. (refs #6734)
