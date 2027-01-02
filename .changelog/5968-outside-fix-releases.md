---
section: Fixed
audience: user
area: blockers
---

- **A blocker another session recorded lets go after an outside fix.** With
  `--lens-guard`, the next commit is refused once and names the file. The one
  after runs, and its result names the files nobody checked. If the recorded
  text comes back, the commit is refused again. (refs #5968)
