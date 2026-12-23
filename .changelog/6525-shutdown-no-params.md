---
section: Fixed
audience: user
area: lsp
---

- **Language servers now exit when pi-lens stops them.** The LSP shutdown and exit messages take no parameters, but pi-lens sent an empty object with them. Haskell's server ignored both, and others such as rust-analyzer and typos rejected them, so pi-lens killed those servers instead. (refs #6525)
