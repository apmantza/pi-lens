---
section: Fixed
audience: user
area: blockers
---

- **Concurrent pi-lens processes no longer lose each other's durable updates.** Turn state, turn-end findings, guidance, actionable warnings, test-run records and learned mutation attribution now merge under one cross-process lock. (refs #6381)
