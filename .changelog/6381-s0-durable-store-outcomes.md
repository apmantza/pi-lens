---
section: Changed
audience: internal
---

- **Durable-store commits return explicit physical outcomes.** A commit answers written, skipped, deleted, contention, refusal, a failed phase, or a hook failure after publication; recovery records carry the actual outcome instead of refusal text. (refs #6381)
