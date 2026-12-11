---
section: Fixed
audience: user
area: blockers
---

- **Each session in a shared project now keeps its own turn-end message.** When two sessions worked in one project, the second session's turn end replaced the first one's unread blocker message, and the first session was not told about that blocker again. Each session now gets its own message, advisories included, on its next prompt, and a blocker that was fixed since, or a test failure a newer run replaced, is no longer told from it. (refs #5999)
