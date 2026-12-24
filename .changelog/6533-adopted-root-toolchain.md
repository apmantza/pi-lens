---
section: Fixed
audience: user
area: lsp
---

- **A project outside the trusted one no longer starts its own `gopls`.** When you edited a file in such a project and `$GOBIN`, `$GOPATH` or `~/go/bin` led into it, pi-lens ran that copy without permission. On Windows, a Go or Cargo folder that links to a project's file is now judged by the file that starts. (refs #6533)
