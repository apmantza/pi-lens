---
section: Fixed
audience: user
area: runners
---

- **The taplo and shellcheck linters now defer to a toml or bash server pi-lens can start.** A language server pi-lens installed itself used to read as absent, so the CLI linter ran beside it and reported the same findings twice. A server already in pi-lens's own tool store now starts even when installs are off or pi has no trust answer for the project. The linter still runs whenever the server would not start: in a project you did not trust, where no built-in server starts, and when the project's only taplo is npm `@taplo/cli`, which has no language server. A server command missing at one root, or while the project was untrusted, is now tried again at another root and after you trust the project. (refs #5410)
