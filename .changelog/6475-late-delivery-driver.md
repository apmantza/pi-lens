---
section: Added
audience: internal
---

- The tool-smoke nightly has a new gating step, `--lsp-late-delivery`: a real pi session edits a seeded file on each language server, and the row judges what the agent reads when the diagnostic arrives late. The local nightly runs it too. (refs #6475)
