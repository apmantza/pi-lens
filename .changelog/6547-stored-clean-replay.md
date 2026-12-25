---
section: Fixed
audience: user
area: lsp
---

- **A full check no longer repeats a clean answer after a project file changed.** `lsp_diagnostics` with
  `paths` or a directory, and `lens_diagnostics` with `mode=full`, reuse a stored
  result only while no file of the repository changed, also after a restart.
  These changes do not show: a file outside the repository, a package edited by
  hand in `node_modules` or a venv, and a folder only tools write, such as
  Cargo's `target`. A running tsserver also keeps the old version of files such
  as `node_modules/.prisma`. With `typescript-language-server` a full check asks
  for each file's diagnostics instead of waiting for one second of silence, which
  read a large file clean too early. A file without an answer after 15 seconds is
  listed as not confirmed. (refs #6547)
