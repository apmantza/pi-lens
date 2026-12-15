---
section: Fixed
audience: user
area: lsp
---

- **Cold TypeScript spawns no longer burn the full wait budget.** When an edit itself spawned the server, the sync confirm that decides a clean file now runs to the 2.5 s backstop instead of the 1 s push budget, and every touch row names the servers it waited on. (refs #6172)
