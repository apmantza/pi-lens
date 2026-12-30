---
section: Fixed
audience: user
area: blockers
---

- **An edit now checks files that import through a file that passes names on.** A re-exporting `index.ts`, a Dart `export` or `part`, a C or C++ header that includes another, and a Ruby `require` or shell `source` chain used to hide their importers, so a broken caller read as clean. `module_report` and `project_report` blast radius count them too. (refs #3811)
