---
section: Fixed
audience: user
area: lsp
---

- **A TypeScript check on an edit now keeps its hints and your excluded codes.** When pi-lens asked the TypeScript server for an answer after an edit, deprecation and unreachable-code hints went missing. The `lsp_diagnostics` tool also listed codes that `diagnostics.ignoredCodes` excludes. (refs #6043)
