---
section: Fixed
audience: user
area: lsp
---

- **An error a language server has just reported is no longer lost.** An error
  was dropped when it arrived while pi-lens checked which files still exist, or
  when the server sent an empty report about the file that it had been asked for
  before it reloaded the project. On Windows, each cross-file check after an
  edit also emptied the stored results. That check now keeps these errors.
  (refs #6104)
