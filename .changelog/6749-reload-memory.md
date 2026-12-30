---
section: Fixed
audience: user
area: host
---

- **A reload no longer keeps earlier copies of pi-lens in memory.** Each
  `/reload` in pi left the replaced copy loaded, so memory grew by several
  megabytes every time until pi was restarted. (refs #6749)
