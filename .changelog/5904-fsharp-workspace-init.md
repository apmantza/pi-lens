---
section: Fixed
audience: user
area: lsp
---

- **F# files now type-check in a loaded project.** The server's initialize request now carries `initializationOptions: { AutomaticWorkspaceInit: true }`, the option fsautocomplete needs to load a workspace project, so `.fs` files get diagnostics without an operator `serverOverrides` entry. (refs #5904)
