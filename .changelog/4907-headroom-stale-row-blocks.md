---
section: Fixed
audience: internal
---

- The test-timeout headroom check exits 1 under `--fail-on-new` when a baseline row names a test the reports no longer carry, as it does for a new offender; the advisory CI step is unchanged, so a stale row can no longer sit in the ledger behind a local green. (refs #4907)
