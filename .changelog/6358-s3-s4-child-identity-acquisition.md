---
section: Changed
audience: user
area: host
---

- **Process snapshots share work while preserving caller coverage and freshness.** Concurrent child identity reads run before registry writes, discovery and usage share observations for 250 ms, signal checks stay fresh, and aborted or expired callers release their waiter capacity. A caller whose absolute deadline outlives a running acquisition queues for its own observation instead of being cut short, and a timed-out scanner holds its flight until its kill/verify teardown settles, so its result keeps the termination verdict — including when the kill itself fails with an error. Malformed process tables remain unavailable. (refs #6358)
