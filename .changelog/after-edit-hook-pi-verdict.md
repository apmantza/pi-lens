---
section: Changed
audience: user
area: host
---

- **The Claude Code after-edit hook now judges an edit as pi does.** Your agent
  hears every error in the file with its advice, and a warning only when the
  edit added it. An error that the edit leaves behind is said again at the turn
  end, which also says when it is gone. A check that did not answer is named,
  never read as clean. `pilens_analyze` still lists everything. (refs #6776)
