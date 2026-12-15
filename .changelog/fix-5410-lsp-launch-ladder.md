---
section: Fixed
audience: user
area: runners
---

- **The taplo and shellcheck linters now defer to a toml or bash server pi-lens can start.** A language server pi-lens installed itself used to read as absent, so the CLI linter ran beside it and reported the same findings twice. A server already in pi-lens's own tool store now starts even when installs are off or the project is not trusted, and the toml server starts a trusted project's `node_modules/.bin/taplo`. A server command missing at one root, or while the project was untrusted, is now tried again at another root and after you trust the project. (refs #5410)
