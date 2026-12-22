---
section: Fixed
audience: user
area: blockers
---

- **Session start no longer stalls folding a large change log.** A 100k-row log replays in the background, retires missing paths, and its folded sequence bounds the next session's replay. (refs #5984)
