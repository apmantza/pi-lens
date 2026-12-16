---
section: Fixed
audience: user
area: lsp
---

- **F# edits are no longer refused for an error the file does not have.** Each change and its save went to fsautocomplete at once. It handled the save first and then applied the change a second time, so a balanced file read as `#endif has no matching #if` on its empty last line and the commit stayed blocked. The save now goes out once the server has answered the change. A language server's row on a line past the end of the file is withheld as stale, as the widget already did. (refs #6218)
