---
section: Fixed
audience: user
area: install
---

- **Each Python tool now installs into its own virtual environment.** The jedi and
  cmake language servers shared one and broke each other. A tool that no longer
  starts there is reinstalled on next use. pi-lens keeps the old `pip-tools`
  folder, so existing installs use up to about 190 MB more disk. (refs #6504)
