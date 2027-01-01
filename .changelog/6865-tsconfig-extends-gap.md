---
section: Fixed
audience: user
area: lsp
---

- **A tsconfig that extends a missing package now names the cause.** Errors that only the missing settings cause become labelled warnings naming the config, the file it could not load and the remedy, while real errors keep blocking. (refs #6865)
