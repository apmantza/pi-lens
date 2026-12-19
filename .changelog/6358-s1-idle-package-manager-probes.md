---
section: Changed
audience: user
area: host
---

- **Session startup no longer probes installed package managers.** Session start no longer runs the eager manager finder and global prefix inventory before demand; the first real global tool fallback lookup resolves those directories on demand under the same trust policy. (refs #6358)
