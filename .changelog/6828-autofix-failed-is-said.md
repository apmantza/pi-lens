---
section: Fixed
audience: user
area: runners
---

- **A failed autofix is now reported instead of reading as clean.** When a fixer refuses
  its config, crashes or times out, the result names the fixer and the cause beside
  the file's status, and the file write still succeeds. `detekt` no longer runs as an autofix
  tool, because it corrects nothing without its `detekt-formatting` plugin. (refs #6828)
