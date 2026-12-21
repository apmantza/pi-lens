---
section: Fixed
audience: user
area: lsp
---

- **A primary-only workspace pull keeps cached auxiliary findings.** A clean pull answer now covers only the server that pulled, so cached findings from scanners that did not run survive in the workspace diagnostics cache. (refs #6434)
