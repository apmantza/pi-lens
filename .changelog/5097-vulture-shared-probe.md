---
section: Fixed
audience: user
area: runners
---

- **Pressing Esc no longer marks vulture as unavailable.** A session check that had joined the same availability check as the cancelled tool call was told vulture could not run, and skipped it until the retry delay had passed. The check now runs to its end for everyone waiting on it. (refs #5097)
