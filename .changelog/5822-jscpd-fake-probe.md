---
section: Fixed
audience: internal
---

- The fake scanner the jscpd report-root witnesses plant answers its availability probe from the shell, so a slow node start can no longer turn the jscpd lane transient and leave a witness waiting for a scan that never spawns. (refs #5822)
