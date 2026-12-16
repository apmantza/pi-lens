---
section: Added
audience: internal
---

- The LSP rules pi-lens's verdicts depend on are one list in `clients/lsp/spec-contract.ts`, and the nightly smoke now measures each installed server against it: an initialize record, a version on every publish, and a publish after every change, with the other rules marked pending. (refs #6247)
