---
section: Changed
audience: internal
---

- **Full scans, file filters, the codebase model and review-graph extraction reuse one attribute walk per run and batch pending probes.** The internal change keeps generated-attribute answers and git output buffers bounded for 5,000-file loops, restores a 1 MiB capture floor for long attribute values, and leaves file-role verdicts unchanged. (refs #6647)
