---
section: Fixed
audience: user
area: runners
---

- **Python files without a ruff config now get fewer blockers.** Style and security
  rules from the bundled ruff config are warnings. Syntax errors, code that breaks
  when it runs and newly added unused code still block. The `pyright` command no
  longer repeats a check the Pyright language server already answered under the
  same config. A `[tool.ruff.*]` sub-table now counts as ruff config. (refs #6815)
