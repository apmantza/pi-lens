---
section: Fixed
audience: internal
---

- The session-start snapshot gate tests pin the sequence-read budget, so a loaded CI runner no longer fails them on the 250 ms default. (refs #6214)
