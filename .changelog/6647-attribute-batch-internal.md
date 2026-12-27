---
section: Changed
audience: internal
---

- **Full scans and file filters reuse one attribute walk per run and one git check per repository.** The internal change keeps generated-attribute lookups bounded for 5,000-file loops without changing file-role verdicts. (refs #6647)
