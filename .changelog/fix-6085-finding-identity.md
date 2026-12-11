---
section: Fixed
audience: user
area: blockers
---

- **A new blocker shows even when its id repeats or shifts an earlier one.** Each finding already seen now holds back one later finding, so a second clippy error of one code, a second mypy error on one line, or a trivy copy above the others blocks as new. The dispatcher and `lens_diagnostics` share one rule for which copy stands: each message at a place is listed once, whatever tool reports it, and messages that differ in case stay two findings. (refs #6085)
