---
section: Fixed
audience: user
area: blockers
---

- **A blocker now stays while another tool still reports the problem.** When you silence only the linter (a disable comment on the line) and the language server still reports the same problem, the recorded blocker holds the commit until no tool reports it. If the server has not answered yet, the blocker waits for that answer. The other tool's next answer without the problem releases it, and so does such an answer to `lens_diagnostics` with `source=lsp`. A plain `lens_diagnostics` call reads what pi-lens already knows and asks no tool. The blocker names the tool that holds it, for example `eslint is silent; typescript still reports it`. (refs #6603)
