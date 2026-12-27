---
section: Fixed
audience: user
area: lsp
---

- **A command that changes many files no longer freezes the session.** Pi-lens
  parsed the whole stored project snapshot again for every changed file. It now
  reads it once per project. (refs #6666)
