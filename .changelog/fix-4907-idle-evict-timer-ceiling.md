---
section: Fixed
audience: user
area: config
---

- **A long idle-eviction window no longer evicts at once.** Setting an idle window such as `PI_LENS_LSP_IDLE_EVICT_MS=2592000000` (30 days) released the language-server client, read-guard state, reverse-dependency index, project snapshot, review graph, workspace-topology cache or MCP word index one millisecond after each use, because Node arms a timer above 2147483647 ms as 1 ms. The nine idle-window variables now clamp a valid value to that ceiling and parse one way, and every other timer knob clamps the same way, as does a delay computed from one. A client that shuts down or dies mid-wait now settles its pending diagnostics wait at once instead of hanging on that clamped deadline, as does a wait armed after it died, and the touch reports that wait unanswered and keeps its earlier findings. (refs #4907)
