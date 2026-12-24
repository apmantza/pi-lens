---
section: Fixed
audience: user
area: runners
---
- **A slow linter's answer is no longer thrown away.** A lint run that outlives the dispatch budget now reports at turn end if the file has not changed since it started. A linter whose own process times out gets one background retry per session, and the agent is told the file is not checked until it answers. The retry ends with one message: findings, checked clean, or not checked with the reason. (refs #6520)
