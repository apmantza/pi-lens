---
section: Fixed
audience: user
area: lsp
---

- **An MCP session that never sends `pilens_turn_end` now releases its language servers when it idles.** The MCP host restarts the session idle window when every tool call and every hook-driven analyze request starts and when it ends, so the five servers that stay up for a whole session (rust, kotlin, powershell, expert, svelte) are released after the idle window (six minutes by default) and start again on the next call. Before, only a turn end armed that release, and a client that only read diagnostics kept them until the process exited. (refs #5700)
