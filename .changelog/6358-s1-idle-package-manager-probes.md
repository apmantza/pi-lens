---
section: Changed
audience: user
area: host
---

- **Session startup no longer probes installed package managers.** An idle pi-lens session starts no `which`/`where` finder or global prefix query; the first real global tool fallback lookup resolves those directories on demand under the same trust policy. (refs #6358)
