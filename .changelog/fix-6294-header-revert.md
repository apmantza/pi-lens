---
section: Fixed
audience: user
area: lsp
---

- **A C file reads clean again after its header's change is reverted.** After a header was broken and then restored, `lsp_diagnostics` kept reporting the including file's old error, although clangd had already re-checked it clean. A file whose server just received a save of another file now waits, within its usual budget counted from that save, for the server's next answer instead of replaying the stored one. (refs #6294)
