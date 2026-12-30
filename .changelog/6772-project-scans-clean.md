---
section: Fixed
audience: user
area: runners
---

- **Project scans no longer read clean when they are not.** The govulncheck
  findings are read and placed on your code or `go.mod`, madge runs on `src/`
  layouts, vulture findings survive a different working directory, and trivy
  searches `dist/`, `build/` and `vendor/` for secrets. (refs #6772)
