---
section: Fixed
audience: user
area: lsp
---

- **Python files now use the repo's pyright config even below a nested requirements.txt.** The Python project root is the nearest directory holding pyrightconfig.json, ty.toml or a pyproject.toml with a pyright, basedpyright or ty table (a sub-table such as `[tool.ty.rules]` counts), and only without one does a nearer requirements.txt or setup.py decide it. A nested project with its own config, or with its own Python environment (a `.venv` or `venv` when the project is trusted, or one a relative `UV_PROJECT_ENVIRONMENT` names inside it), keeps its own root. A config above the session directory never replaces a nearer project. (refs #5978)
