---
section: Added
audience: internal
---

- The LSP rules pi-lens's verdicts depend on are one list in `clients/lsp/spec-contract.ts`, and the nightly smoke now measures each installed server against three of them: the initialize reply, whether a publish's optional version names the document it answers, and whether the server publishes after each change. Each cell records whether it matched the previous night's cell from the same server version, and the other rules read pending. (refs #6247)
