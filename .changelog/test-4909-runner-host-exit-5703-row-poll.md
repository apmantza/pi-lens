---
section: Fixed
audience: internal
---

- The SIGKILLed-host runner witness no longer fails with ENOENT while the host has not yet written `instances.json` or the runner has not yet written its owner file: the ledger-row probe answers "no row yet" and the owner read waits for the file. (refs #4909)
