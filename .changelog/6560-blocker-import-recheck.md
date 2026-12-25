---
section: Fixed
audience: user
area: blockers
---

- **A blocker now goes away when its fix lands in a directly imported file.** A
  type-aware linter such as oxlint can block a file because of what the file
  imports. When a directly imported file changes, the turn end now runs the
  linters behind that file's blockers again, once per change. A blocker that is
  gone is reported resolved, one that is still there keeps blocking, and one
  that could not be checked says so. Thanks to @adamhl8 for the report.
  (refs #6560)
