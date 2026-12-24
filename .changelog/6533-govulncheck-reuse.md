---
section: Fixed
audience: user
area: install
---

- **An installed govulncheck is no longer installed again.** It now runs a copy in `$GOBIN`, `$GOPATH/bin` or `~/go/bin` that is not on `PATH`, including offline, and does not update it. It does not start that copy, or another project's own `gopls`, from a folder whose project may not run code. A refused formatter no longer counts as a clean edit, and a commit check that cannot list the repository's files no longer asks for a smaller commit. (refs #6533)
