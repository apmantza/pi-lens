---
section: Fixed
audience: user
area: host
---

- **A second MCP server on a project no longer takes the first server's hooks.** Before, the newer server replaced the project's hook socket, so it answered the first session's PostToolUse and Stop hooks, and once it exited the first session got `turn-end skipped (no-listener)` on every Stop. A server now takes the socket over only when nothing answers on it, such as a killed server's leftover file. Otherwise it runs without the hook channel and `pilens_health` shows `mcp-warm-socket-held` once. (refs #5986)
