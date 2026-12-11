---
section: Fixed
audience: user
area: blockers
---

- **Each session in a shared project now keeps its own turn-end message.** When two sessions worked in one project, the second session's turn end replaced the first one's unread blocker message, and the first session was not told about that blocker again. Each session now gets its own message on its next prompt. (refs #5999)
