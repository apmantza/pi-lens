---
section: Fixed
audience: internal
---

- **Conformance probe keeps a crashed server's cell only when its observation window closed before the exit.** Each probe declares its window once, and an open or unlisted window reads inconclusive. (refs #6247)
