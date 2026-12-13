---
section: Fixed
audience: user
area: host
---

- **Normal pi quits now join pending registry writes.** This prevents an ordinary heartbeat still writing at quit from leaving pi's row behind after its language server ends. The registry and log drains and the synchronous exit lock wait share one 500 ms quit time limit. Mixed registry builds retire older exit cleanup targets and preserve the armed quit deadline across late older-build writes. A leftover row is reported as unconfirmed cleanup. (refs #6081)
