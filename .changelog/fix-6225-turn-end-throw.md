---
section: Fixed
audience: user
area: blockers
---

- **A finding survives a turn end that fails part-way.** When a cache file could not be written, late linter findings and errors in dependent files were lost. They are now reported at the next turn end. (refs #6225)
