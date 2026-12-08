---
section: Fixed
audience: user
area: lsp
---

- **Shared diagnostics probes now live until their last caller leaves.** Escape cancels an in-flight pull using the caller’s captured signal, failed workspace loads record their cause instead of timeout reports, and superseded warmups save no project snapshot. Rejected shared probes record their errored outcome. (refs #5911)
