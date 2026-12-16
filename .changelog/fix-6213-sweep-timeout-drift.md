---
section: Fixed
audience: user
area: blockers
---

- **A slow file check no longer hides an outside change from the turn-end sweep.** When one file check stalled past the sweep's time limit, the sweep gave up but still marked the files it had passed as seen, so a change made outside the agent was never reported, and a file that stayed slow stopped the sweep for good. After a timeout the sweep now reports the changes it found before the slow file, moves past that file, and names it in its skip entry. After an abort it leaves its record as it was. (refs #6213)
