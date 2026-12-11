---
section: Fixed
audience: user
area: host
---

- **Normal pi quits now join pending registry writes.** This prevents an ordinary heartbeat still writing at quit from leaving pi's row behind after its language server ends. The existing quit time limit still applies. A leftover row is reported as unconfirmed cleanup. (refs #6081)
