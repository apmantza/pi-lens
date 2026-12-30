---
section: Fixed
audience: user
area: lsp
---

- **Reading a file in a subagent no longer warms up a language server.** Subagent light mode already skipped the server start at session start, but the first `read` started one anyway. An edit, a write, or an explicit LSP tool call still starts it, so the first check after an edit can take longer or arrive later. When the server is slow to start, that edit says the file is not fully checked, and a subagent that ends there never sees the error. Set `PI_LENS_SUBAGENT_FULL=1` to start servers early again; main sessions are unchanged.
