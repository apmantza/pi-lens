---
section: Changed
audience: user
area: host
---

- **Process snapshots share work while preserving caller coverage and freshness.** Concurrent child identity reads run before registry writes, discovery and usage share observations for 250 ms, signal checks stay fresh, and aborted or expired callers release their waiter capacity. Malformed process tables remain unavailable. (refs #6358)
