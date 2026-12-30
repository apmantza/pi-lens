---
section: Fixed
audience: user
area: host
---

- **Pi's own `read`, `grep`, `find` and `ls` are no longer mistaken for editing tools.** When another program changed a file while one of them ran, pi-lens could treat later calls as edits, and refuse a `grep` with "Edit without read". A name already saved by an older version is ignored. (refs #6721)
