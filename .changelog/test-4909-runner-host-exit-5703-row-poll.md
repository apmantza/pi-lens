---
section: Fixed
audience: internal
---

- The SIGKILLed-host runner witness no longer fails with ENOENT when its host has not yet written `instances.json`: the ledger-row probe now answers "no row yet" so its poll waits for the row. (refs #4909)
