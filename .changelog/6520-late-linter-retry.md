---
section: Fixed
audience: user
area: runners
---
- **A slow linter's answer is no longer thrown away.** A lint run that outlives the dispatch budget now reports at turn end if the file has not changed since it started. A linter whose own process times out gets one background retry per session in the project root it was announced for, and the agent is told the file is not checked until it answers. The retry ends with one message decided from what its findings, delta and marks leave: findings, no new findings, the suppressed count, checked clean, or not checked with the reason, and a partial result keeps its findings beside the did-not-finish line. (refs #6520)
