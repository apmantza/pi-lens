---
section: Fixed
audience: user
area: lsp
---

- **Changes in a dependency outside the project are noticed for Pyright and gopls.** The folders named by Pyright's `extraPaths`, and by local `replace` and `use` lines in `go.mod` and `go.work`, are now watched, so an edit there by another program reaches the language server. Pyright can take about 5 seconds to re-check. A `go.work` project without a `vendor` folder no longer reads as unconfirmed. (refs #6637)
