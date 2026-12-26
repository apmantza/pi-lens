---
section: Fixed
audience: user
area: blockers
---

- **Old warnings stay out of an edit.** The first edit of a file listed every
  warning the file already had as introduced by it. A line added above, a
  whole-file rewrite, or a language server that was slow on the last write did
  the same. pi-lens now lists a warning only when the edit touched its line, the
  file is new, or its tool had checked the file before and did not report it.
  The panel and `lens_diagnostics` with `mode=all` still show them all. With
  `--no-delta`, turn end lists every warning in the file. Errors are not
  affected. (refs #6636)
