---
section: Fixed
audience: user
area: lsp
---

- **A language server you turned off stays off after pi loads the extension again.** Pi can load pi-lens more than once in one process, for example for a second session. The later session then started the servers its project had turned off in `lsp.disabledServers`. (refs #4909)
