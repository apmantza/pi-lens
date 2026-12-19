---
section: Fixed
audience: user
area: lsp
---

- **Late version-less scanner answers now trigger one fresh scan.** A burst of overlapping edits whose answers arrive out of order no longer leaves the file unconfirmed forever; the turn-end drain re-sends the latest bytes once so the findings reach the agent. (refs #6230)
