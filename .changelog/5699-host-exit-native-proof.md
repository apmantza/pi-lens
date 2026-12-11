---
section: Changed
audience: internal
---

- The host-exit leak tests now run on macOS and Windows, not only Linux: a language server that ignores stdin EOF and SIGTERM must be gone after the MCP host and pi end, and a runner's process group must end with its host. (refs #5699)
