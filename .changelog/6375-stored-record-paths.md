---
section: Fixed
audience: user
area: tools
---

- **Stored records name the file you meant.** In a project opened through a folder link, a secret in a committed file is marked tracked, not untracked, and `/lens-tdi` counts a file once. A file reached by `..` after a linked folder is the one the system opens, for the complexity baseline and for the check that an advisory is still current. (refs #6375)
