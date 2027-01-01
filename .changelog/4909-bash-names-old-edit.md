---
section: Fixed
audience: user
area: blockers
---

- **A shell command is no longer blamed for the edit made just before it.** A file you edited a moment before a bash call could be checked again as that command's write, and the result then showed a status line or a finding about a command that wrote nothing. (refs #4909)
