---
section: Fixed
audience: user
area: lsp
---

- **A broken Rust file is no longer reported clean on a second check.** When a
  project file such as `Cargo.toml` got a new date, pi-lens checked the same text
  again and lost the compiler error that rust-analyzer had already sent. Every
  later check then called the file clean. Now pi-lens asks for the error again,
  and says the file is unconfirmed until rust-analyzer has answered.
  `lsp_navigation workspaceDiagnostics` now gives a single file the same verdict
  as `lens_diagnostics source=lsp`. It no longer says "0 diagnostics" for an
  unconfirmed file, or "timed out" for one the server confirmed. (refs #6592)
