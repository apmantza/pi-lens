---
section: Fixed
audience: user
area: blockers
---

- **A git checkout that moves a blocked file keeps the commit gate shut.** The blocker now follows the file to its new path, and a checkout that deletes a file marks its importers as not checked. (refs #6746)
