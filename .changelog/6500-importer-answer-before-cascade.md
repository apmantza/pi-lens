---
section: Fixed
audience: user
area: lsp
---

- **An importer error reported while other checks were still running now reaches you.** The cascade judged a language server's answer against the moment the cascade started, so a server that answered during a slow linter lost the answer and the importing file read as unchecked. It now compares the answer with the moment the edit was sent to the server. (refs #6500)
