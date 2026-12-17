---
section: Fixed
audience: internal
---

- The six-prompt #5998 formatter case now carries a 60 s per-test budget sized from its measured loaded runtime, and the six sibling cases in the same file that measured over half the default cap under load carry the same budget. (refs #6309)
