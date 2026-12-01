---
section: Fixed
audience: user
area: host
---

- **A `fresh` MCP analysis no longer leaves its worker in `instances.json`.** The worker now waits for its spawned commands' registry rows before it exits. Before, a row write slowed by another session could keep the worker's exit from removing its entry, and the next session logged it as exited without shutdown. (refs #5831)
