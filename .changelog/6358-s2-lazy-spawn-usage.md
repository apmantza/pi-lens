---
section: Changed
audience: user
area: host
---

- **Spawn resource sampling starts lazily and can be disabled.** Short-lived tool children are recorded as explicitly unsampled (`sampleCount: 0` with a reason) instead of being queried immediately at spawn, and `PI_LENS_SPAWN_USAGE=0` turns off only optional spawn usage sampling. (refs #6358)
