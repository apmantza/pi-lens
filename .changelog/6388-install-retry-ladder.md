---
section: Fixed
audience: user
area: install
---

- **A linter whose install failed is now retried in the same session.** The first
  retry waits 5 minutes and the second waits 10 more, instead of the linter
  staying off until the next session. After three failures it waits for the next
  session, so an offline host does not try a linter install on every edit. Biome
  autofix, ast-grep, knip and madge still try once. A managed tool whose version
  check timed out is checked again after 30 seconds, not 60. (refs #6388)
