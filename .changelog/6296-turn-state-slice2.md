---
section: Fixed
audience: user
area: blockers
---

- **Per-turn write and advisory state no longer leaks between concurrent sessions.** A secondary session's tool results and cut advisory lanes stay on its own turn-state cell, so the primary's write-to-edit autofix state, reported files and parked advisories survive another session's turn end or the primary's reset. (refs #6296)
