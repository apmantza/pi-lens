---
section: Fixed
audience: user
area: lsp
---

- **Changes in a dependency outside the project are noticed for Pyright and gopls.** The config of each is now read:  Pyright's `extraPaths` and the local `replace` and `use` folders of `go.mod` and `go.work`, so an edit there by another program reaches the language server. Pyright can take about 5 seconds to re-check. A `go.work` project without a `vendor` folder no longer reads as unconfirmed. (refs #6637)
