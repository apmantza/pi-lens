---
section: Changed
audience: internal
---

- **One reader for the LSP server settings.** `resolveLspConfig` takes the merged config and the registry compiler reads its result; the unused second resolver is removed. No change in behaviour. (refs #2372)
