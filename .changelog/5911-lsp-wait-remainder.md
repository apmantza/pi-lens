---
section: Fixed
audience: user
area: lsp
---

- **Shared diagnostics probes now live until their last caller leaves.** A file that shares a server's first-contact probe is confirmed only from its own diagnostics, and keeps waiting for them within its own budget. Escape cancels an in-flight pull through the caller's captured signal and stops the readiness retry at once; another call's Escape no longer cancels a wait that captured none. Failed workspace loads record their cause instead of timeout reports, and superseded warmups save no project snapshot. A rejected probe records an error, not a timeout, and a probe a replacement server superseded no longer marks that server unsupported. (refs #5911)
