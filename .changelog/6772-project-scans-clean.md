---
section: Fixed
audience: user
area: runners
---

- **Project scans no longer read clean when they are not.** The govulncheck
  findings are read and placed on your code or `go.mod` (the turn-end advisory
  names only what your code calls), madge runs on `src/`
  layouts, vulture findings survive a different working directory, and trivy
  searches `dist/`, `build/` and `vendor/` for secrets. (refs #6772)
