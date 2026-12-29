---
section: Fixed
audience: user
area: tools
---

- **A batch or directory diagnostics check now lists primary errors before auxiliary hints.** The 200-diagnostic cap keeps primary errors, primary rows, auxiliary errors, then other auxiliary rows in original order, and names any hidden errors. The `pi-lens-analyze` report lists blocking findings first. (refs #6680)
