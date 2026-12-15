---
section: Fixed
audience: user
area: blockers
---

- **A second session in one project now honours `ignore` and its own root.** When pi loaded pi-lens afresh for that session (the uncached loader, or the cached one after another session switched projects), the session was declined as a concurrent secondary and kept the host process's working directory as its root, so ignored files were analysed and in-repo files were treated as external. The session now takes its own directory as the root of the loaded instance it runs on; a root another session already set stays. (refs #6192)
