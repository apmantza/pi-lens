---
section: Fixed
audience: user
area: lsp
---

- **A language server that answers after the edit's wait has ended is no longer ignored.** Its first answer now reaches the agent at the end of the turn or run, and an error in it blocks a commit until a later answer no longer has it. This holds for every language server. (refs #6094)
