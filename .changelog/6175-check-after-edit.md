---
section: Fixed
audience: user
area: lsp
---

- **Some long checks just after an edit now answer sooner.** When
  `lsp_diagnostics` is asked with a long `waitMs` and a Python, Lua, CUE,
  Terraform or Dart server (or typos, zizmor, fallow) has already answered
  clean, it waits that server's own time after the last change: terraform-ls
  about 1.5 s instead of 8 s. Other servers, gopls and clangd included, and a
  default call are unchanged. (refs #6175)
