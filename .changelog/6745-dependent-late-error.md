---
section: Fixed
audience: user
area: blockers
---

- **A late error in a dependent file is told and holds the commit.** When you changed a file and the language server answered about a file that uses it only after the edit's check had ended, the error reached nobody and `git commit` passed. It is now named once at the next request or turn end, and holds the commit until it is fixed. (refs #6745)
