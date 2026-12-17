---
section: Fixed
audience: user
area: lsp
---

- **A cancelled diagnostics pull now retries when the server asks.** A server that answers ServerCancelled with retriggerRequest true is re-asked once instead of being recorded as a pull failure. (refs #6232)
