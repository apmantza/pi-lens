---
section: Fixed
audience: user
area: install
---

- **An installed govulncheck is no longer installed again.** It now runs a copy in `$GOBIN`, `$GOPATH/bin` or `~/go/bin` that is not on `PATH`, including offline; it does not update a copy it finds. (refs #6533)
