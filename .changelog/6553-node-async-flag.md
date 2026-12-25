---
section: Changed
audience: internal
---

- Node 22 test workers run with `--experimental-async-context-frame`, so tests spend less time on async hooks. The Windows test job and the daily full run go without it, as users do. (refs #6553)
