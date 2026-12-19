---
section: Fixed
audience: internal
---

- The opaque-rewrite read-guard case in runtime-tool-result now skips unrelated pre-edit capture and complexity analysis and takes the lane-scaled 5 s ceiling, so it stays inside the Windows lane budget. (refs #6122)
