---
section: Changed
audience: user
area: blockers
---

- **A finding is told once, then named in one line.** The agent used to get the
  same blocker from the tool result and again at the end of the turn, and the
  same test failures in full after every run. It now gets the full text once and
  one short line after that, with the file, line and rule. The full text comes
  back when the finding changes, and when the conversation no longer holds it,
  for example after a compaction or `/tree`. (refs #6599)
