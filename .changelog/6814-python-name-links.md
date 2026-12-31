---
section: Fixed
audience: user
area: tools
---

- **A Python call no longer links to an unrelated function only because it shares its name.** Module reports, impact and cascade stop listing files that never import it. `from pkg import mod` now counts as an import of `pkg/mod.py`. (refs #6814)
