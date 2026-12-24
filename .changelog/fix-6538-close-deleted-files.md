---
section: Fixed
audience: user
area: lsp
---

- **A deleted file is closed on its language server.** The document stayed open, so the server kept answering from the old text: an importer could read clean while the module was gone, and a Swift file written again with the same bytes could lose its finding. (refs #6538)
