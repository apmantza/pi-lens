---
section: Fixed
audience: user
area: lsp
---

- **A file you delete no longer leaves its importers looking clean.** When a tool call deletes or moves a file or folder, its importers show as not checked until a new check answers, and unused-code results are computed again. The commit gate drops a finding only while the file, or the exact file it imports, is still gone. A renamed file keeps its finding until its new path is checked. A Rust file reads as unconfirmed while its crate still declares a deleted module. On Windows, the server now rechecks open files. A refused `lsp_diagnostics` batch no longer sends anything to a language server. Not covered: files moved and edited at once, unnamed deletes, importers past limits. (refs #6541)
