---
section: Fixed
audience: user
area: lsp
---

- **A server's error on a line the file lacks no longer refuses edits.** When a language server answers with a line the file does not have, pi-lens now withholds that answer, says the file was not fully checked, and sends the server the file's real bytes. fsautocomplete is also declared to re-check a document it is sent again, so a dependent sent before its rewritten dependency is checked again once the dependency arrives. (refs #6218)
