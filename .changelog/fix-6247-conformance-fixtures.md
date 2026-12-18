---
section: Fixed
audience: internal
---

- **Real-server probes stop counting the fake LSP fixture as a server.** The conformance probe, server-capability inventory, and clean-signal probe select their fixtures through `realServerFixtures()`, while the nightly clean gate keeps lua-custom-provenance as its custom-primary provenance row; the generated docs drop the fake emmylua rows and the lua-custom-provenance silentOnClean drift warning. (refs #6247)
