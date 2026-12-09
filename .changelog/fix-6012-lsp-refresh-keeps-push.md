---
section: Fixed
audience: user
area: lsp
---

- **A language server's refresh request no longer erases the errors it just reported.** A Rust edit with an error only `cargo check` finds (a borrow of a moved value) could read `✓ Rust clean`: rust-analyzer publishes those errors and sends `workspace/diagnostic/refresh` a few milliseconds later, and pi-lens cleared the published findings along with its pull results. A refresh now drops only what pi-lens pulled and asks again; what the server pushed stays until the server withdraws it. (refs #6012)
