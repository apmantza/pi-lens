---
section: Fixed
audience: user
area: lsp
---

- **A language server that was not found is reported as missing, not as a missing project.** When every launch path for a server such as fsautocomplete came back not-found, `lsp_diagnostics` and `lens_diagnostics` told the agent that no project root was found and to look for a `.fsproj`; they now name the server and the paths tried, and keep the project sentence for a server that did run at a directory it cannot analyse. (refs #6051)
