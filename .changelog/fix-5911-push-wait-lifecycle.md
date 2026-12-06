---
section: Fixed
audience: user
area: lsp
---

- **A diagnostics wait now ends when its answer no longer matters.** When the client dies, the caller presses Escape, a sync check wins or the auxiliary grace cuts a server off, the push wait and the wait for a loading server to be ready clear their timers at once, instead of holding them up to the configured `PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS`; a pull retry stops before its next request. A dead or interrupted wait reads as unanswered and keeps earlier findings, a server whose client died is no longer counted as timed out, and a session started during the startup warmup no longer receives the previous session's word index. (refs #5911)
