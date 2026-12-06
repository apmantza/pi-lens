---
section: Fixed
audience: user
area: runners
---

- **Opengrep scans now exclude warned paths from analyzed coverage.** When Opengrep reports a partial scan and warns on specific files, those files are no longer counted as analysed, so findings on them stay live instead of being retired by a scan that never fully read them. A warned path spelled through a symlink or with backslash separators counts as the same file, a warning that names its file only in `spans[].file` is read the same way, and a warning that names no file at all keeps every scanned file's findings live for that run. (refs #2962)
