---
section: Fixed
audience: user
area: blockers
---

- **A formatted file no check covered no longer reads clean.** Below 70 columns, a generated file that a formatter rewrote had a check mark and the word `clean`, although nothing had analysed it. The row now gives the reason, and a formatted file whose checks are still running reads `pending`. A `lens_diagnostics` full scan and a resumed session no longer turn such a file into a clean one: it stays `pending` until a check completes on it. (refs #5258)
