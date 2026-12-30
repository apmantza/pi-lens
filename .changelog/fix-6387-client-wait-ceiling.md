---
section: Fixed
audience: user
area: lsp
---

- **A very large `waitMs` now waits for a starting language server.** A
  `lens_diagnostics source=lsp` call with a `waitMs` above 2,147,483,647 ms
  gave up after 1 ms while the server was still starting, because Node fires a
  longer timer at once. The wait now stops at that limit instead. (refs #6387)
