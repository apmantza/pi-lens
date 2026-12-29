---
section: Fixed
audience: user
area: runners
---

- **Pressing Esc during a tool call no longer marks vulture as unavailable.** A session check that had joined the same availability check was told vulture could not run, and skipped it until the retry delay had passed. The check now runs to its end for everyone waiting on it. A scan shared with the cancelled call still stops with it, and the next check starts a new one. (refs #5097)
