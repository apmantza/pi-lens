---
section: Fixed
audience: user
area: blockers
---

- **A blocker marked false-positive the way the STOP block shows it now leaves the footer too.** A mark with only the line and the message, or with the rule split out of a `[rule] message` line, opened the commit gate but left the blocker in the footer and in `lens_diagnostics source=session`. Both now read marks through the commit gate's own filter. A mark that hides none of the findings pi-lens holds for the file now says so instead of answering "marked". (refs #5967, #5999)
