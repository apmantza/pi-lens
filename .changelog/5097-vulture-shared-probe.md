---
section: Fixed
audience: user
area: runners
---

- **Pressing Esc during a tool call no longer marks a tool as unavailable.** A check that had joined the cancelled call was told the tool could not run. This hit vulture's version check and the first install of any tool pi-lens installs on first use, such as knip, madge or jscpd. The check or install now runs to its end, and the cancelled call stops waiting for it. (refs #5097)
