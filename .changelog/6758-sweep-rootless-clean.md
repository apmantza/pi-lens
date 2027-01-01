---
section: Fixed
audience: user
area: lsp
---

- **`mode=full` no longer calls a file clean when its server had no project for it.** In `lens_diagnostics`, a server that needs a project, such as rust-analyzer without a `Cargo.toml`, can answer with nothing for a file it never checked. The full scan now counts that file as unconfirmed and says why, as `lsp_diagnostics` does. Stored full-scan results from older versions are checked again once. (refs #6758)
