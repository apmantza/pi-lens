---
section: Fixed
audience: user
area: lsp
---

- **The first Python check now finishes when the server confirms a clean file.** With an explicit server command, a refresh during startup could leave the check waiting another 20 seconds. Confirmed pull answers also keep their acceptance date when a diagnostic source retires. Confirmed findings remain usable across readiness changes, and retained pull answers honor the caller’s freshness baseline. Completed retry holds no longer report an exhausted pull. (refs #6114)
