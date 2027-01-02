---
section: Fixed
audience: user
area: host
---

- **Two pi sessions in one process now share one pi-lens.** A late language server answer reaches the session that made the edit instead of being lost between two loaded copies, and `/reload` still picks up a new build. (refs #6905)
