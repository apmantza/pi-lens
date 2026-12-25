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
  `lsp_navigation workspaceDiagnostics` says the same for a single file, instead
  of "0 diagnostics". (refs #6592)
