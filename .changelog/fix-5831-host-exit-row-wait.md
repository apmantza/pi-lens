---
section: Fixed
audience: user
area: host
---

- **A `fresh` MCP worker now removes its `instances.json` entry despite a late row write.** The worker waits for those row writes before it exits; before, a late write kept the exit from removing the entry. The next session then logged it as exited without shutdown. A registry lock held past the exit hook's 500 ms wait can still skip the removal. (refs #5831)
