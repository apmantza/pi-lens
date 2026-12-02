---
section: Fixed
audience: user
area: lsp
---

- **A module created mid-session now clears its importer's TS2307.** With a classic
  (JavaScript) TypeScript server, pi-lens asks the language server to reload its
  projects when it still reports a just-created module as missing. An importer that
  pi-lens has not opened yet gets the reload before its first check, but only when
  its file is older than the new module and names it; one edited after the module was
  created waits for the server to report the error. (refs #5835)
