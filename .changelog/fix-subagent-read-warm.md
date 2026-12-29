---
section: Fixed
audience: user
area: lsp
---

- **Reading a file in a subagent no longer warms up a language server.** Subagent light mode already skipped the server start at session start, but the first `read` started one anyway. An edit, a write, or an explicit LSP tool call still starts it, so the first check after an edit can take longer or arrive later. Main sessions and `PI_LENS_SUBAGENT_FULL=1` are unchanged.
