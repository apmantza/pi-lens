---
section: Fixed
audience: user
area: config
---

- **A long idle-eviction window no longer evicts at once.** Setting an idle window such as `PI_LENS_LSP_IDLE_EVICT_MS=2592000000` (30 days) released the language-server client, read-guard state, reverse-dependency index, project snapshot, review graph, workspace-topology cache or MCP word index one millisecond after each use, because Node arms a timer above 2147483647 ms as 1 ms. The nine idle-window variables now clamp a valid value to that ceiling and parse one way, and every other millisecond wait, timeout, delay or debounce knob that reaches a timer (the LSP client's ten waits, the warm-up, rename, notify, pull, sweep and sync budgets, the install and refresh timeouts, the cascade settle wait, the persist debounces) clamps the same way, and so does a delay computed from one. (refs #4907)
