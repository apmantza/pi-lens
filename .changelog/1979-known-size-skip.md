---
section: Fixed
audience: user
area: blockers
---

- **Edits are faster in projects too large for the review graph.** Each edit
  walked the whole project again only to skip the graph again, and parsed the
  stored snapshot to save an empty import index. (refs #1979)
