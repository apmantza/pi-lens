---
section: Fixed
audience: user
area: blockers
---

- **A linter error now says when pi-lens cannot tell if it is old.** At the first edit of a file, pi-lens asks the linters what was already wrong. A linter that was too slow, or gave no verdict, used to count as "the file was clean", so an old error read as yours. An error that run did report is still old. Any other still blocks, and now says that its age is unknown and why. (refs #4483)
