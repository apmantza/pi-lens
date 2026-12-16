---
section: Fixed
audience: user
area: lsp
---

- **Fallow findings now refresh after an edit.** Fallow only rescans when it is told a file was saved, so an edit could leave its earlier answer in place. Pi-lens now sends that save notice for fallow, and a changed file reads its fresh findings. The edit check now sends the save notice to every auxiliary server that asks for saves, so opengrep also rescans on save. A measured opengrep touch took 524 ms, against 520 ms before. (refs #6173)
