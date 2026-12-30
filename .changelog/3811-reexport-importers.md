---
section: Fixed
audience: user
area: blockers
---

- **An edit now checks files that import through a re-exporting file.** In
  TypeScript and JavaScript, editing a file behind an `index.ts` used to check
  neither the index nor its importers, so a broken caller read as clean. (refs #3811)
