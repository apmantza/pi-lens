---
section: Fixed
audience: user
area: lsp
---

- **The first check of an F# project file now waits for its result.** The F#
  language server needs two to four seconds for the first file of a project, and
  pi-lens stopped waiting after one and a half. A check through
  `lens_diagnostics` with `source=lsp` now waits up to five seconds, so the
  first one returns the errors instead of an unconfirmed result. The automatic
  check after an edit still waits at most two and a half seconds, so on a slow
  machine the first one can still end unconfirmed. An empty answer for an F# script now waits until the server confirms
  that it checked that document version, and a close or version change cannot reuse a late confirmation.
  Thanks to rtmigo for the report and the measurements. (refs #6050)
