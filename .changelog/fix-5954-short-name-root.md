---
section: Fixed
audience: user
area: lsp
---

- **Windows 8.3 short-name session roots now receive LSP diagnostics.** Session roots and file keys are now canonicalised through `normalizeMapKey`, so workspaces under short-name paths like `C:\Users\RUNNER~1` or symlinked directories are no longer declined as outside the session. (refs #5954)
