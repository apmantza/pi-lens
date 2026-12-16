---
section: Fixed
audience: user
area: runners
---

- **taplo and shellcheck skip a file only after its toml or bash server answered it.** A language server pi-lens installed itself used to read as absent, so the CLI linter ran beside it and reported the same findings twice. A server already in pi-lens's own tool store now starts even when installs are off. The linter is skipped only after that server returned its findings for the file in the same run; when the server is turned off, skips the file (empty, or too large), is refused, or crashes, the linter runs. A server command missing at one root, or while the project was untrusted, is now tried again at another root and after you trust the project. (refs #5410)
