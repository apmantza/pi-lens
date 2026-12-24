---
section: Fixed
audience: user
area: runners
---

- **A check that ran only in part is no longer reported as clean.** When an ast-grep rule fails or no rules load, a project scan cannot fully check a file, or a secret, vulnerability, cycle or dead-code scanner produces no result, the report now says so. (refs #5258)
