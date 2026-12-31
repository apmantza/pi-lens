---
section: Fixed
audience: user
area: blockers
---

- **Turn end no longer names a file you did not edit.** A deleted file could be reported, and held against a commit, as the same-named file one folder up, and `app/app/mod.py` as `app/mod.py`. (refs #6375)
