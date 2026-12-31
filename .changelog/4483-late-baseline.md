---
section: Fixed
audience: user
area: blockers
---

- **A slow linter no longer holds a commit for an error that was there before.** At a file's first edit, pi-lens gives the linters half a second to say what was already wrong. The errors of a slower one had an unknown age and held every commit until the session ended. pi-lens now asks it again after the turn, and says once that an error it finds in the old text is older than the session. This works for rules of oxlint, ESLint, ruff and golangci-lint that follow no import, while the session changed no other file and ran only commands known to read. Any other error holds as before. (refs #4483)
