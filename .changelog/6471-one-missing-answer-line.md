---
section: Changed
audience: user
area: blockers
---

- **A missing language-server answer no longer costs a turn or repeats itself.** When a server has not answered by the end of a turn, the next message the agent receives anyway names it, once per session. A primary server is no longer called auxiliary, a finding already published when the final wait ends is delivered, and what the same check publishes later is delivered without repeating it. A blocker stays recorded until the check that would clear it has finished. A primary still unanswered when its turn-end retries run out now leaves a coverage-gap record. (refs #6471)
