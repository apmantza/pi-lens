---
section: Fixed
audience: user
area: lsp
---

- **A file you delete no longer leaves its importers looking clean.** When the agent deletes, moves or renames a file or a folder (`rm`, `git rm`, `mv`, `rename_file` or a language-server edit), pi-lens now tells every check that depends on it. A file that imported the deleted one shows as not checked until a new check answers, and an old error in it no longer counts as current. Unused-code results are computed again, and every open file in a deleted folder is closed in its language server. A Rust file that uses a deleted module reads as unconfirmed until its `mod` line is gone, because Rust reports only the `mod` line. A refused `lsp_diagnostics` batch no longer sends anything to a language server. (refs #6541)
