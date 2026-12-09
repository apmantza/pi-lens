---
section: Fixed
audience: user
area: lsp
---

- **Python files now use the repo's pyright config even below a nested requirements.txt.** The Python project root is the nearest directory holding pyrightconfig.json, ty.toml or a pyproject.toml with a pyright, basedpyright or ty table, and only without one does a nearer requirements.txt or setup.py decide it. A nested project with its own config keeps its own root, and the venv lookup stays behind project trust. (refs #5978)
