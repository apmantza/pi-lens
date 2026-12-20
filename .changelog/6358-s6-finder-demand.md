---
section: Changed
audience: user
area: host
---

- **Windows manager probes resolve in process.** Package-manager availability and the first fallback tool lookup ask the existing in-process Windows resolver instead of spawning `where.exe` for each manager. (refs #6358)
