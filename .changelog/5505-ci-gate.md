---
section: Changed
audience: internal
---

- `CI gate` checks the blocking jobs in `ci.yml`, including lint and hot-path latency. The verdict tool no longer queries the unused merge queue. (refs #5505)
