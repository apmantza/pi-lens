---
section: Fixed
audience: user
area: host
---

- **A pi quit now removes its own registry row on a slow machine too.** When the quit's 500 ms budget ran out while a heartbeat still held the registry lock, pi kept its row in `instances.json`, and the next session reported that pi as having exited without shutdown. The exit now removes the row in that case as well, and a row it still cannot remove names the reason. (refs #6081)
