---
section: Fixed
audience: user
area: lsp
---

- **Haskell's language server now exits when pi-lens stops it.** The LSP shutdown and exit messages take no parameters, but pi-lens sent an empty object with them. haskell-language-server ignored both, so pi-lens killed it on each shutdown. (refs #6525)
