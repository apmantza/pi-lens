---
section: Fixed
audience: user
area: blockers
---

- **Importers of a once-blocked file are checked.** A file with its own blockers skips its importer check; when a later edit two dependencies below it clears the blocker, the importers are now checked too. (refs #6162)
