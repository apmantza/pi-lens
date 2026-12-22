---
section: Fixed
audience: internal
---

- The LSP budget smoke writes each edited text to its file and sends it as a save, as an agent's edit does. Gleam no longer loses the seeded finding to a drift resync, and a save-only server gets `didSave` (refs #6469, #6475).
