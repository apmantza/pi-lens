---
section: Security
audience: internal
---

- Require `cross-spawn` 7.1.2 or later within 7.x through `overrides`. This closes GHSA-ghv9-86vm-4v8m, a critical command injection when spawning batch files on Windows. Every copy in the dev tree now resolves to 7.1.2. The shipped bundle does not include `cross-spawn`. (refs #5864)
