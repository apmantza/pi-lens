---
section: Fixed
audience: user
area: host
---

- **The Claude Code after-edit hook now records which lines an edit changed.** Turn-end
  checks count only those lines as changed, as they do in pi, instead of the whole file
  with its imports. The edit also joins the change log, and it is recorded even when the
  analysis of the file fails. An edit whose lines the hook does not state still counts
  the whole file. (refs #6776)
