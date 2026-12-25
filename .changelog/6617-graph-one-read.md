---
section: Fixed
audience: user
area: blockers
---

- **An edit made while pi-lens reads a file can no longer hide its imports for good.**
  The project graph could forget what a file imports when the file changed or
  could not be opened during a read, for example during a save or a branch
  switch. Stored graphs are rebuilt once after the update. (refs #6617)
