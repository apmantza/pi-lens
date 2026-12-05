---
section: Fixed
audience: user
area: runners
---

- **Opengrep scans now exclude warned paths from analyzed coverage.** When Opengrep reports a partial scan and warns on specific files, those files are no longer counted as analysed, so findings on them stay live instead of being retired by a scan that never fully read them. (refs #2962)
