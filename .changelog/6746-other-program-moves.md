---
section: Fixed
audience: user
area: blockers
---

- **A blocked file moved by another program keeps the commit gate shut.** Before the next tool call, pi-lens asks git where a missing blocked file went, and its blocker follows the file. If the file was also edited, or git cannot answer, the gate refuses one commit and says what is unchecked. (refs #6746)
