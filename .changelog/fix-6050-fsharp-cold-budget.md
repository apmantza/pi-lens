---
section: Fixed
audience: user
area: lsp
---

- **The first check of an F# project file now waits for its result.** The F#
  language server needs two to four seconds for the first file of a project, and
  pi-lens stopped waiting after one and a half. A check through
  `lens_diagnostics` with `source=lsp` now waits up to five seconds by default,
  so the first one can return the errors instead of an unconfirmed result. The
  automatic check after an edit still waits two and a half seconds by default,
  so on a slow machine the first one can still end unconfirmed. For an F#
  script, an empty answer counts only after the server says it checked that
  document version; if that notice does not come before the wait ends, the
  check reads unconfirmed. Thanks to rtmigo for the report and the
  measurements. (refs #6050)
