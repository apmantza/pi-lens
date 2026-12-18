---
section: Changed
audience: internal
---

- The nightly LSP conformance matrix now gives each probed row a declared-versus-observed verdict (`conforms`, `contradicts` on a spec rule, `policy-unmet` on a pi-lens policy rule, `client-fault` where the client, not the server, broke the rule (an applyEdit answer), `not-declared`, `not-exercised`, and `unjudged` for a probed rule with no verdict entry), probes whether a server answers an identical re-send (the rule behind `resendRecheck`), reports the rules the client decides in one client row, and ends with a per-flag evidence table that names each flag's carriers and reads each measured flag from the field its probe records. A night the budget cuts reads incomplete and names the servers it did not reach. Report-only; no client behaviour changes. (refs #6279)
