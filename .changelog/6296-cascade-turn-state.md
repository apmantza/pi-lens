---
section: Fixed
audience: user
area: blockers
---

- **Cascade findings no longer leak between concurrent sessions.** A subagent turn end drains only its own cascade runs and pending computes, so the primary session receives its own findings on its next turn end. (refs #6296)
