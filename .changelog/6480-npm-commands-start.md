---
section: Fixed
audience: user
area: install
---

- **The `pi-lens` and `pi-lens-mcp` commands start from an npm install.** Both crashed at launch with `Cannot find package`, because they need two packages that only pi supplies; the commands now carry their own copy. (refs #6480)
