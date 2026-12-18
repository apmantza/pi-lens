---
section: Fixed
audience: internal
---

- **Conformance probe stops counting the fake LSP fixture as a server.** The conformance fixture selection excludes lua-custom-provenance's fake custom server, while the nightly clean gate keeps the fixture as its custom-primary provenance row. (refs #6247)
