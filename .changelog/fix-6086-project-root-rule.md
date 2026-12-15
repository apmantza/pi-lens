---
section: Fixed
audience: user
area: runners
---

- **mypy now runs where its config lives, so a repo-root `[tool.mypy]` applies to nested packages.** A file under a nested package with its own `requirements.txt` ran mypy in that package, where mypy 1.10 found no config and reported the file clean; the nested venv's mypy is still the one that runs. The ruff and black formatters now pick the same project root as the ruff runner. (refs #6086)
