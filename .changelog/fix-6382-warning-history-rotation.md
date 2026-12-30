---
section: Fixed
audience: user
area: blockers
---

- **The warning history files now stop growing without limit.** The two per-project history files, `actionable-warnings.jsonl` and `code-quality-warnings.jsonl`, rotate to one `.1` backup at `PI_LENS_MAX_LOG_SIZE_MB` (10 MB by default). Turn end no longer waits for the disk to write them, and text that looks like a credential is redacted first. (refs #6382)
