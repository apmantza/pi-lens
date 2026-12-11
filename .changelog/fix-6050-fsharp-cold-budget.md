---
section: Fixed
audience: user
area: lsp
---

- **The first check of an F# project file now returns its finding.** The F#
  language server needs two to four seconds to load a project and report its
  first error. pi-lens used to stop waiting after one and a half seconds and
  report the check as inconclusive, and only the second check showed the error.
  It now waits up to five seconds. A loose `.fsx` script outside a project is
  not changed by this. Thanks to rtmigo for the report and the measurements.
  (refs #6050)
