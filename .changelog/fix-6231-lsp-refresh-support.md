---
section: Changed
audience: user
area: lsp
---

- **Language servers now see a declared diagnostic refresh capability.** A server that waits for `workspace.diagnostics.refreshSupport` before asking the client to pull diagnostics again, such as rust-analyzer, now sends that refresh. (refs #6231)
