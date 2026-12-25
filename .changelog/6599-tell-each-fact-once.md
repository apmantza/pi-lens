---
section: Changed
audience: user
area: blockers
---

- **The agent is told each finding once, and sees only what an autofix changed.**
  A repeated blocker or test failure is one short line with the file, line and
  rule; the full text comes back when it changes, or when the conversation no
  longer holds it, for example after a compaction. An autofix shows the changed
  lines instead of the whole file. (refs #6599)
