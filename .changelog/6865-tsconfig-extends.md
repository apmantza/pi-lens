---
section: Fixed
audience: user
area: lsp
---

- **A missing tsconfig `extends` target is now named.** Errors that TypeScript's default options produce become warnings, and the message names the config and the target to install or restore. Errors already reported stay until the language server restarts. (refs #6865)
