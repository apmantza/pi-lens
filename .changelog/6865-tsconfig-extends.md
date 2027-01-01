---
section: Fixed
audience: user
area: lsp
---

- **A missing tsconfig `extends` target is now named.** Errors that TypeScript's default options produce become warnings, unless the project sets the option itself, and the message names the config and the target to install or restore. Once the target is there, a TypeScript server reloads and gives fresh answers; a server that cannot reload keeps the label until it restarts. Where pi-lens cannot tell which config the server uses, errors keep blocking. Svelte files are covered too. (refs #6865)
