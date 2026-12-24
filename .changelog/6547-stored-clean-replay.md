---
section: Fixed
audience: user
area: lsp
---

- **A full check no longer repeats a clean answer after the project changed.** `lsp_diagnostics` with
  `paths` or a directory, and `lens_diagnostics` with `mode=full`, kept a stored
  clean result when another program deleted, renamed or changed a module behind
  a re-export, also after a restart. A stored result is now reused only while no
  project file has changed since. An unchanged project is still answered from
  storage. After any change, the next full check asks the language servers about
  every file again, which takes longer on large projects. (refs #6547)
