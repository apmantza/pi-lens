---
section: Fixed
audience: user
area: blockers
---

- **A late error from an extra checker now holds the commit.** When ast-grep,
  or a project-configured opengrep, zizmor or typos, answered after an edit's
  result was returned, its blocking finding was only an advisory and `git
  commit` went through. It is now recorded as a blocker, as the same finding
  is when it arrives in time, and a later clean answer clears it. A late ast-grep
  error on lines the edit did not change is told and holds nothing, as on time.
  (refs #3897)
