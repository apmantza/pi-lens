---
section: Fixed
audience: user
area: host
---

- **A reload no longer adds another copy of pi-lens to memory.** Each
  `/reload` in pi left the replaced copy loaded, so memory grew by several
  megabytes every time until pi was restarted. (refs #6749)
