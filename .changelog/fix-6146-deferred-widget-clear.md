---
section: Fixed
audience: user
area: blockers
---

- **A deferred scanner's footer warning clears when it settles.** The turn-end delivery now updates the file's widget record, so a clean settle clears the warning, findings show in the footer counts, and a skip names its cause. (refs #6146)
