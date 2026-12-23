---
section: Fixed
audience: user
area: lsp
---

- **A language server that answers after the edit's wait has ended is no longer ignored.** Its first answer now reaches the agent at the end of the turn or run, and an error in it blocks a commit until a later answer no longer has it. This holds for every language server. Still missed: an answer that replaces one the edit already used, and a finding that a server which reports only changes (such as Marksman) found before the next edit and that the agent had not yet been told. (refs #6094)
