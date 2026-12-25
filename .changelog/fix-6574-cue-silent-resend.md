---
section: Fixed
audience: user
area: lsp
---

- **CUE and C++ files stay confirmed clean after another project file changes.** When a file was
  added or changed, pi-lens sent each open file to its server again. These two servers do not answer
  for an unchanged text, so the file read "check timed out" until its next edit. A clean CUE file is
  still checked again after another file is deleted or a file of another type changes. (refs #6574)
