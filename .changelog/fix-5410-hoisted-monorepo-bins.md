---
section: Fixed
audience: user
area: runners
---

- **Tools hoisted to a monorepo root are now found from a subpackage.** A trusted project's root `node_modules/.bin` or `.venv/bin` serves a file in a nested package, nearest first, and no lookup reads above the project root any more. (refs #5410)
