---
section: Fixed
audience: user
area: blockers
---

- **Per-turn write and advisory state no longer leaks between concurrent sessions.** A secondary session's tool results and cut advisory lanes stay on its own turn-state cell, so the primary keeps its write-to-edit autofix state and reported files across a secondary session's turn end, and a live secondary's parked lane survives the primary's reset. (refs #6296)
