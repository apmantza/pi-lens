---
section: Fixed
audience: user
area: blockers
---

- **Turn end now keeps the right path for files you edited or deleted.** A deleted file could be reported, and held against a commit, as the same-named file one folder up, and `app/app/mod.py` as `app/mod.py`. (refs #6375)
