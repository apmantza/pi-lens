---
section: Fixed
audience: user
area: blockers
---

- **Dash file names now keep their Git edit checks.** Explicitly staged files after a pending merge keep their checks when their names start with a dash after `--`. Git restore, checkout, move, and removal also preserve these literal file names. (refs #5896)
