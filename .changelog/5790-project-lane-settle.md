---
section: Fixed
audience: user
area: blockers
---

- **A clean knip, trivy or secrets scan clears its commit-gate hold in the same step.** A held record's project-lane sections no longer wait for the next turn end once a fresh clean scan covers them; a failed or timed-out scan still holds them. (refs #5790)
