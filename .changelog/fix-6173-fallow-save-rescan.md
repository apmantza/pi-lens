---
section: Fixed
audience: user
area: lsp
---

- **Fallow findings now refresh after an edit.** Fallow only rescans when it is told a file was saved, so an edit could leave its earlier answer in place. Pi-lens now sends that save notice for fallow, and a changed file reads its fresh findings. (refs #6173)
