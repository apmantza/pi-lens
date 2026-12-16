---
section: Fixed
audience: user
area: lsp
---

- **A stale empty answer no longer passes as a clean check.** Servers such as typescript-language-server, yaml-language-server and marksman publish diagnostics without saying which edit they describe. When two edits went out before the first answer arrived, that first answer was taken as the second edit's. A check now takes an empty answer only once it can tell which edit it belongs to, and otherwise reports the file as unconfirmed. (refs #6230)
