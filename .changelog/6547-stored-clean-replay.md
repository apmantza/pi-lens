---
section: Fixed
audience: user
area: lsp
---

- **A full check no longer repeats a clean answer after a project file changed.** `lsp_diagnostics` with
  `paths` or a directory, and `lens_diagnostics` with `mode=full`, reuse a stored
  result only while no file of the repository changed, also after a restart.
  Generated folders such as `.nuxt`, `coverage` and `node_modules/.prisma` count.
  Three kinds of change do not show: a file outside the repository, a package
  edited by hand inside `node_modules` or a venv, and a folder only tools write,
  such as Cargo's `target`. With `typescript-language-server` a full check now
  asks for each file's diagnostics instead of waiting for one second of silence,
  which read a large file clean before its check ended. A file whose answer does
  not come within 15 seconds is listed as not confirmed. (refs #6547)
