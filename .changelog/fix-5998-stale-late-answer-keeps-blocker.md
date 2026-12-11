---
section: Fixed
audience: user
area: blockers
---

- **A blocked commit no longer goes through after the same content is saved again.** When a slow type check answered late and the file was then written again with the same bytes, pi-lens dropped the blocker and let `git commit` pass with the error still in the file. The blocker now stays until a current check no longer reports it. (refs #5998)
