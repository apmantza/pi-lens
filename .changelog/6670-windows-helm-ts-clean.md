---
section: Fixed
audience: user
area: runners
---

- **Tool availability now reuses the installer's first-use probe verdict.** A Windows runner no longer probes the same binary twice, and the installer resolves a PATH command to its real executable. (refs #6670, #6118)
