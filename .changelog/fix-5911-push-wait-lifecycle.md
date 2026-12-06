---
section: Fixed
audience: user
area: lsp
---

- **A diagnostics wait now ends when its answer no longer matters.** When the client dies, the caller presses Escape, a sync check wins or the auxiliary grace cuts a server off, the wait clears its timer at once instead of holding it up to the configured `PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS`. A dead or interrupted wait reads as unanswered and keeps earlier findings, and a session started during the startup warmup no longer receives the previous session's word index. (refs #5911)
