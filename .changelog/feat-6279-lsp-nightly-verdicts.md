---
section: Changed
audience: internal
---

- The nightly LSP conformance matrix now gives each probed row a declared-versus-observed verdict (`conforms`, `contradicts`, `not-declared`, `not-exercised`), probes whether a server answers an identical re-send (the rule behind `resendRecheck`), reports the rules the client decides in one client row, and ends with a per-flag evidence table. Report-only; no client behaviour changes. (refs #6279)
