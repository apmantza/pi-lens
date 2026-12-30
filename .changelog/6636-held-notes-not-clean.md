---
section: Fixed
audience: user
area: blockers
---

- **A write no longer says clean over a warning it cannot date.** When pi-lens held a warning back because it could not tell whether it was new, the write result said the file was clean. It now says there are no blockers and how many notes it cannot tell about. (refs #6636, #6475)
