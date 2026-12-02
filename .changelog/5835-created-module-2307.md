---
section: Fixed
audience: user
area: lsp
---

- **A module created mid-session now clears its importer's TS2307.** With a classic
  (JavaScript) TypeScript server, pi-lens asks the language server to reload its
  projects when an open or first-opened importer references a just-created module,
  so even a never-opened importer resolves it on the first check. (refs #5835)
