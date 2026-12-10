---
section: Fixed
audience: internal
---

- The capability matrix writes `pull` for a server only after a document pull answered. A server whose pulls only time out reads push-only, and its row moves to the held table until its clean-behavior settles. (refs #6014)
