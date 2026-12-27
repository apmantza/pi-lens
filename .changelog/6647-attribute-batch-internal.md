---
section: Changed
audience: internal
---

- **Full scans and file filters reuse one attribute walk per run and batch pending probes per 4,096 paths.** The internal change keeps generated-attribute answers and git output buffers bounded for 5,000-file loops without changing file-role verdicts. (refs #6647)
