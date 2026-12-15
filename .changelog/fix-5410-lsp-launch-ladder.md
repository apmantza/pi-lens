---
section: Fixed
audience: user
area: runners
---

- **The taplo and shellcheck linters now defer to a managed toml or bash server.** A language server pi-lens installed itself used to read as absent, so the CLI linter ran beside it and reported the same findings twice. A server command missing at one root, or while the project was untrusted, is now tried again at another root and after you trust the project. (refs #5410)
