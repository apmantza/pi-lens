---
section: Fixed
audience: user
area: host
---

- **A second MCP server on a project no longer takes the first server's hooks.** Before, the newer server replaced the project's hook socket, so it answered the first session's PostToolUse and Stop hooks, and once it exited the first session got `turn-end skipped (no-listener)` on every Stop. A server now takes the socket over only when nothing answers on it, such as a killed server's leftover file. Two servers started together over a killed server's leftover file no longer both take it. A server that does not take the socket runs without the hook channel, and `pilens_health` shows `mcp-warm-socket-held` once per session. A server whose lock file cannot be written (a shared `/tmp` where another user owns the directory) still takes a free socket. (refs #5986)
