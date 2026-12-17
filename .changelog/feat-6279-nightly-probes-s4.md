---
section: Changed
audience: internal
---

- The nightly LSP conformance matrix fixes five carried slice-3 findings (CR-1 to CR-5), raises the step budget to 3000 s (failing non-zero on a budget-cut partial matrix), adds a fresh-document control for `WATCHED_FILES_NOTICE`, and probes twelve more rules (`MIDWRITE_RECOVERY`, `SERVER_STATUS_READY`, and the ten workspace/registration rules, reaching 38 of 49 rules). Report-only; no client behaviour changes. (refs #6279)
