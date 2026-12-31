---
section: Fixed
audience: user
area: blockers
---

- **A finding now names the file in the folder its tool ran in.** `cue vet` in a subfolder could name a same-named file at the project root, and a relative path could lose a folder named like the project or move to a parent folder. (refs #6375)
