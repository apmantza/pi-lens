---
section: Fixed
audience: user
area: host
---

- **A `fresh` MCP analysis's worker waits for its spawned commands' row writes before it exits.** Before, a row write that landed late could keep the worker's exit from removing its `instances.json` entry. The next session then logged it as exited without shutdown. A registry lock held past the exit hook's 500 ms wait can still skip the removal. (refs #5831)
