---
section: Fixed
audience: user
area: blockers
---

- **An edit that breaks an importing file is no longer reported clean.** The
  project graph could forget what a file imports when the file changed while
  pi-lens was reading it, for example during a save or a branch switch. A later
  break in that file then went unreported. Stored graphs are rebuilt once after
  the update. (refs #6617)
