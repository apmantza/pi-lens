---
section: Fixed
audience: user
area: lsp
---

- **A fixed error no longer stays after a late clean answer.** When a language server answered after the edit had stopped waiting, the error you had already fixed could stay recorded, block a commit and be shown again. That answer now clears it. (refs #6417)
