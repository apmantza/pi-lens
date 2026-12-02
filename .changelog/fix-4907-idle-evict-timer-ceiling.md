---
section: Fixed
audience: user
area: config
---

- **A long idle-eviction window no longer evicts at once.** Setting an idle window such as `PI_LENS_LSP_IDLE_EVICT_MS=2592000000` (30 days) released the language-server client, read-guard state, reverse-dependency index, project snapshot, review graph or MCP word index one millisecond after each use, because Node arms a timer above 2147483647 ms as 1 ms. The eight idle-window variables now clamp to that ceiling and parse one way. (refs #4907)
