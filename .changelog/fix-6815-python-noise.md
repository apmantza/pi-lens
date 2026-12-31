---
section: Fixed
audience: user
area: runners
---

- **Python files without a ruff config now get fewer blockers.** Style and security
  rules from the bundled ruff config are warnings, and only syntax errors and code
  that breaks when it runs block. The `pyright` command no longer repeats a check
  the Pyright language server already answered. (refs #6815)
