---
section: Fixed
audience: user
area: lsp
---

- **A file no longer reads clean after another program changes a file it depends on.**
  Before a diagnostics answer, pi-lens compares the closed files its language
  servers watch and tells them of every one that changed or was deleted, so a
  Rust module, a Go package two imports away, and a changed Python module are
  read again. It looks at the asked file's own project too, not only at the
  working directory. In a project too large to check, the answer reads
  unconfirmed instead of clean.
  (refs #4535)
