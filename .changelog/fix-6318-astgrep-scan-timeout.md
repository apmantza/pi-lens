---
section: Fixed
audience: internal
---

- Bound the ast-grep self-scan child with a 60 s timeout derived from CI step history, and report a stalled or killed scan as a failed scan with its timeout and elapsed time. (refs #6318)
