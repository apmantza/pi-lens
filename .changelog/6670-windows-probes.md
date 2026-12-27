---
section: Fixed
audience: user
area: runners
---

- **Windows tool probes and clean TypeScript rechecks now reuse real verdicts.** The installer resolves a bare Windows PATH command to its executable and the runner takes that probe verdict; tsserver sync requests name the open document's URI. (refs #6670, #6118)
