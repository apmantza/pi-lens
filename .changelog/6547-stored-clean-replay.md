---
section: Fixed
audience: user
area: lsp
---

- **A full check no longer repeats a clean answer after the project changed.** `lsp_diagnostics` with
  `paths` or a directory, and `lens_diagnostics` with `mode=full`, reuse a stored
  result only while no project file changed, also after a restart. After any
  change, the next full check asks the language servers about every file again.
  With `typescript-language-server` that check is faster and finds errors it
  missed: it asks tsserver for each file's diagnostics instead of waiting for one
  second of silence, which read a large file clean before its check ended. With
  the scanners (ast-grep, typos) off, 597 files take 37 s, not 435 s; with them
  on, 118 files take 43 s, not 72 s. (refs #6547)
