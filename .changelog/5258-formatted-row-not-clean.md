---
section: Fixed
audience: user
area: blockers
---

- **The narrow widget no longer calls an unanalysed formatted file clean.** Below 70 columns, a generated file that a formatter rewrote had a check mark and the word `clean`, although nothing had analysed it. The row now gives the reason, and a formatted file whose checks are still running reads `pending`. (refs #5258)
