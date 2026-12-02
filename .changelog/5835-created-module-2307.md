---
section: Fixed
audience: user
area: lsp
---

- **A module created mid-session now clears its importer's TS2307.** With a classic
  (JavaScript) TypeScript server, pi-lens asks the language server to reload its
  projects when it still reports a just-created module as missing. An importer that
  pi-lens had not opened before can show the error once more before it clears. (refs #5835)
