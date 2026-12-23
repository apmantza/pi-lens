---
section: Fixed
audience: user
area: install
---

- **Each Python tool now installs into its own virtual environment.** The jedi and
  cmake language servers shared one and broke each other. A tool that no longer
  starts there is reinstalled on next use, and the old `pip-tools` folder is
  removed once per-tool environments hold all of its packages. (refs #6504)
