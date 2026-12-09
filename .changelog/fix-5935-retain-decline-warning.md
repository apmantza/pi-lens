---
section: Fixed
audience: user
area: blockers
---

- **pi-lens now warns once per session when context-injection retention declines a batch.**
  The warning names the decline reason, states that later requests lose the
  cached prefix past that point, and points to `contextInjection.retainMaxEntries`
  or `contextInjection.retainMaxBytes` when a cap is reached. (refs #5935)
