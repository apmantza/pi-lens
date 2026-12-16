---
section: Fixed
audience: user
area: blockers
---

- **A blocker marked false-positive the way the STOP block shows it now leaves the footer too.** A mark with only the line and the message opened the commit gate but left the blocker in the footer and in `lens_diagnostics source=session`. They now accept the same spellings the gate does. A mark that matches no finding pi-lens holds for the file now says so instead of answering "marked". (refs #5967, #5999)
