---
section: Changed
audience: internal
---

- Folded the path-identity sweep and the project JSON read ratchet into one kernel registry (`tests/support/kernel-registry.ts`) and one sweep. Each kernel row names its owner module, its primitives and pinned exceptions with reasons. A pinned count is now a ceiling, so a fix that removes a site needs no re-pin, and `auditSymbolCounts` gained the same one-sided mode.
