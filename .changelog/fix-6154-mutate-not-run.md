---
section: Fixed
audience: internal
---

- `scripts/mutate.mjs` now reports `NOT-RUN` (exit 1) when a mutation run executes no targeted case, instead of `SURVIVED`, so an all-skipped run no longer reads as an untested guard. (refs #6154)
