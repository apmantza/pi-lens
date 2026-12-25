---
section: Fixed
audience: user
area: lsp
---

- **A TypeScript server under a custom id no longer reads clean too early at turn end.** An empty first
  list from a `typescript-language-server` you configured under your own id could drop a recorded error
  before the server had checked types. Pi-lens now treats that list as unconfirmed, as it does for the
  built-in entry, and keeps the error until the server proves the file is clean. A server such as
  `vtsls`, which cannot give that proof, still settles by the list it sends. (refs #6597)
