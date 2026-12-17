---
section: Changed
audience: internal
---

- The global bin directory lookup now asks the package managers side by side instead of one after another, in the same preference order, so a Windows session start no longer spends the sum of three or four spawned queries on it. (refs #6122)
