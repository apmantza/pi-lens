---
section: Fixed
audience: user
area: lsp
---

- **Each error now shows only its own quick fixes.** Before, each quick-fix request carried every diagnostic of the file, so one error listed the fixes of others. This also covers the warm attached session and `lsp_navigation`. (refs #6866)
