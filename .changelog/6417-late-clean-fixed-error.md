---
section: Fixed
audience: user
area: lsp
---

- **A fixed error no longer stays after a late clean answer.** When a language server or a helper scanner answered after the edit had stopped waiting, the error you had already fixed could stay recorded, block a commit and be listed again. That answer now clears it, but only when it is about the file as it is on disk: if you broke the file again in the meantime, the commit stays blocked. (refs #6417)
