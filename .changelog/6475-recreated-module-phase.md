---
section: Added
audience: internal
---

- The nightly LSP gate has a `recreatedModule` phase: a module is deleted and written back, and the importer must read clean again. gopls is a declared known red. (refs #6475)
