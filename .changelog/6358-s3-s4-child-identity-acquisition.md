---
section: Changed
audience: internal
---

- Share process-table acquisition through `clients/process-snapshot.ts`: concurrent child starts batch into one query, discovery/usage reuse for 250 ms, and malformed, truncated or over-bound tables answer unavailable. (refs #6358)
