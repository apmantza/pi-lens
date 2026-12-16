---
section: Fixed
audience: user
area: lsp
---

- **Cached diagnostics now refresh after an outside edit the drift check heals.** When pi-lens finds an open file rewritten outside pi and resyncs its server, cached diagnostics whose dependencies include that file are refused and recomputed. (refs #4535)
