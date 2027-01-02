---
section: Fixed
audience: user
area: lsp
---

- **Changes in a dependency outside the project are noticed for Pyright and gopls.** The folders named by Pyright's `extraPaths`, and by local `replace` and `use` lines in `go.mod` and `go.work`, are now watched, so an edit there by another program reaches the language server. Pyright can take about 5 seconds to re-check. `extends` is followed. A missing folder, such as a `vendor` that is not there, no longer leaves a project unconfirmed, and a folder that only the config names never does. (refs #6637)
