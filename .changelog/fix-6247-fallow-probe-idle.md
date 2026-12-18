---
section: Fixed
audience: internal
---

- Keep the conformance probe client alive past its per-server bound so ephemeral-root idle eviction no longer crashes fallow's capture and voids all 38 cells; a crashed server's cells stay inconclusive, name the request it died at, and still write its wire artifact. (refs #6247)
