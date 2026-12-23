---
section: Fixed
audience: user
area: lsp
---

- **Language servers now accept the shutdown pi-lens sends them.** The LSP shutdown and exit messages take no parameters, but pi-lens sent an empty object with them. Haskell's server ignored both, so each stop waited one second, and others such as rust-analyzer and typos rejected them. opengrep and Swift's server still do not complete the shutdown. (refs #6525)
