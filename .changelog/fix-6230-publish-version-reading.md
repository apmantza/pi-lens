---
section: Fixed
audience: user
area: lsp
---

- **A quick second edit no longer takes the first edit's empty answer as its own.** Servers such as typescript-language-server, yaml-language-server and marksman publish diagnostics without saying which edit they describe. When a second edit went out before the first edit's answer arrived, that answer was read as the second edit's. A check now takes an empty answer only once the edits sent account for it. An answer slower than the server's wait can still be read as a later edit's. (refs #6230)
