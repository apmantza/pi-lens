---
section: Fixed
audience: user
area: runners
---

- **mypy now runs where its config lives, so a repo-root `[tool.mypy]` applies to nested packages.** A file under a nested package with its own `requirements.txt` ran mypy in that package, where mypy 1.10 found no config and reported the file clean. mypy now runs at the config with the package on its module search path, and the nested venv's mypy is still the one that runs. The ruff and black formatters read the ruff runner's Python marker table, so ruff's binary comes from a nested package's `.venv` when it has a Python marker. gofmt, dart, nixfmt, cue, gleam and terragrunt-hcl read their language's own marker table. (refs #6086)
