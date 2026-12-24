---
section: Fixed
audience: user
area: runners
---

- **A check that ran only in part is no longer reported as clean.** When an ast-grep rule fails or no rules load, a project scan cannot fully check a file, a parser does not load, or a secret, vulnerability, cycle or dead-code scanner produces no result, the report now says so. A tool that does not apply to the project stays quiet, and a stored scan from an earlier version is run again. (refs #5258)
