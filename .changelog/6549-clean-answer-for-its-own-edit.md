---
section: Fixed
audience: user
area: lsp
---

- **A late clean answer no longer makes the next edit look clean.** When a language server answered one edit only after you had made the next, its "no errors" could be shown as the result of the new edit, even if that edit broke the file, and a commit went through. pi-lens now takes a clean answer only for the edit it belongs to. Until it has one, the file reads as not confirmed, and the commit stays blocked once the server reports the error. (refs #6549)
