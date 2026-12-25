---
section: Fixed
audience: internal
---

- `Prove diff`, `red-on-base` and `Diff coverage` keep their verdict when a
  scratch directory cannot be removed, and the job read of the run reuse check
  stops after 10 seconds. (refs #3801)
