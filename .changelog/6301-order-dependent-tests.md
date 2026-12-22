---
section: Fixed
audience: internal
---

- Three tests no longer depend on what ran before them: the dead-owner census reads a fresh process table, the born-after-start cases start with no earlier file-change state, and the workspace-sweep teardown waits for the snapshot write. (refs #6301, #4909)
