---
section: Fixed
audience: user
area: blockers
---

- **A blocker now stays while another tool still reports the problem.** When you silence only the linter (a disable comment on the line) and the language server still reports the same problem, the recorded blocker holds the commit until no tool reports it. If the server has not answered yet, the blocker waits for that answer. The other tool's next answer or `lens_diagnostics` check without the problem releases it. It says which tool holds it, for example `eslint is silent; typescript still reports it`. (refs #6603)
