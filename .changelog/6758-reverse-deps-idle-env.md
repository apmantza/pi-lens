---
section: Removed
audience: user
area: config
---

- **The `PI_LENS_REVERSE_DEPS_IDLE_EVICT_MS` variable is now removed.** It had no effect: pi-lens never started the idle timer the variable set, so nothing changes in a running session. The index still keeps at most 8 workspaces. (refs #6758)
