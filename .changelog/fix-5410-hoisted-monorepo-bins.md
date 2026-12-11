---
section: Fixed
audience: user
area: runners
---

- **Tools hoisted to a monorepo root are now found from a subpackage.** For a file in the session's repository, a trusted project's root `node_modules/.bin` or `.venv/bin` serves a nested package, nearest first, and the lookup stops at the file's git checkout root, so a repo inside a folder of repos no longer picks up that folder's tools. Files outside the session's repository resolve as before. (refs #5410)
