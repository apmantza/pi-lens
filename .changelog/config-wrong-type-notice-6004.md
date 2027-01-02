---
section: Fixed
audience: user
area: config
---

- **Wrong-typed config values now get a notice and the default.** `maxProjectFiles`, `reviewGraph.maxFiles`, `trivy.*` and `helm.renderValidation.enabled` accept their documented values and report `PILENS_CFG_0005` when a value is mistyped, and the flag, environment and project-key docs now include the missing rows. (refs #6004, #6006)
