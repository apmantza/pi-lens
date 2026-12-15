---
section: Fixed
audience: user
area: lsp
---

- **The first TypeScript edit after a cold start no longer logs a false diagnostics timeout.** When an edit itself starts the server, the sync that confirms a clean file now runs to the measured cold-start bound (13.2 s, loaded p99 of 60 cold touches times 1.5) instead of the 1 s push wait, so a build that answers late sends 3 sync requests instead of 6. Latency does not change for builds that finish under 3.5 s; a slower build now waits for its answer, up to 10 s under the edit hook, instead of reporting inconclusive. (refs #6172)
