---
section: Fixed
audience: user
area: lsp
---

- **Changes in vendored source folders now reach the language server.** A file changed outside the editor under `vendor`, `vendors`, `third_party` or `third-party`, including a manifest or declaration file, is announced to the server that watches it. The project's own files keep their confirmed answer when a vendored folder is over its budget or cannot be read, while vendored files and stored diagnostics answers stay unconfirmed until the vendored look completes. (refs #6637)
