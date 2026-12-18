---
section: Fixed
audience: internal
---

- Fail closed on LSP conformance rename errors: drop the wire-row error message and message-pattern refusal rules, gate and position the probe's rename from prepareRename (sending none after null), and give workspace/symbol twice the measured request window. (refs #6247)
