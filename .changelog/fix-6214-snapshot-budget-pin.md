---
section: Fixed
audience: internal
---

- The session-start snapshot gate tests pin the sequence-read budget, so they no longer run the sequence read on the 250 ms default. (refs #6214)
