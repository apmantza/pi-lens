---
section: Changed
audience: internal
---

- About 180 test files that start a real process but measure no time now run
  three at a time instead of one. The serialized lane keeps the files that read a
  clock, change files other tests load, or fill the runner on their own, and each
  of them has a detected clock read or a written reason. (refs #3801)
