---
section: Fixed
audience: user
area: runners
---

- **A linter that did not check a file no longer reports it clean.** Ignored
  files read as skipped (yamllint, sqlfluff, ruff, biome). Clippy now checks
  test targets and names a file no target compiles. A failed madge run is not
  cached as "no cycles", and a linter that times out says so once. (refs #6733)
