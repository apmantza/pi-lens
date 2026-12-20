---
section: Changed
audience: user
area: host
---

- **macOS process CPU and RSS sampling share the guarded snapshot path.** On macOS, usage sampling reads RSS and cumulative CPU time through the same guarded `ps` query used for Windows process observations instead of a separate `pidusage` call. (refs #6358)
