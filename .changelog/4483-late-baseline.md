---
section: Fixed
audience: user
area: blockers
---

- **A slow linter no longer holds a commit for an error that was there before.** At the first edit of a file, pi-lens asks the linters what was already wrong, and waits half a second. A linter that took longer left its errors of unknown age, and they held every commit until the session ended. pi-lens now lets that linter finish on the old text in the background. An error it finds there stops holding the commit, and pi-lens says once that it is older than the session. Any other still holds, without the note about its age. (refs #4483)
