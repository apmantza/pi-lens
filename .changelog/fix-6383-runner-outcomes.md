---
section: Fixed
audience: internal
---

- Route the remaining runner and scanner status checks through `classifyRunOutcome` so timeouts, signals, spawn errors, empty exits and missing reports classify as `did-not-run`, `rejected-invocation` or `report-missing` consistently. (refs #6383)
