---
section: Fixed
audience: user
area: blockers
---

- **A slow file check no longer hides an outside change from the turn-end sweep.** When one file check stalled past the sweep's time limit, the sweep gave up without a report but still marked the file as seen, so a change made outside the agent was never reported. After a timeout or an abort the sweep now leaves its record as it was, reports the change on the next turn, and names the unchecked files in its skip entry. (refs #6213)
