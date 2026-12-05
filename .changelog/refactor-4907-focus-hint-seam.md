---
section: Changed
audience: internal
---

- `project_report` reads its `focus` hint through the `normalizeFocus` and `focusScore` that `module_report` exports, instead of a byte-identical private copy; a test drives both tools through every focus row. (refs #4907)
