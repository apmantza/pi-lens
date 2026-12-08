---
section: Fixed
audience: user
area: lsp
---

- **Shared diagnostics probes now live until their last caller leaves.** Escape cancels an in-flight pull using the caller’s captured signal, failed workspace loads avoid timeout reports, and superseded warmups save no project snapshot. (refs #5911)
