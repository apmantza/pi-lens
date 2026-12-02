---
section: Fixed
audience: user
area: config
---

- **`rules.<id>.ignorePaths` now stops at the git root like `ignore`.** Inside a git repository
  whose root has its own `.pi-lens.json`, `ignorePaths` no longer merges files above the git root,
  and a repository with no root config inherits only the nearest file above it. (refs #5871)
