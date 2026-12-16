---
section: Fixed
audience: user
area: lsp
---

- **Cached diagnostics now notice a healed outside edit beyond direct imports.** When pi-lens resyncs an open file rewritten outside pi, cached diagnostics are refused where that file sits in scope the import index cannot see: ambient files, unresolved names, unknown-scope findings and sessions with no index. (refs #4535)
