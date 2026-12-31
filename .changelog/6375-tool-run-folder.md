---
section: Fixed
audience: user
area: blockers
---

- **`cue vet` findings now name the file in the folder `cue` ran in.** In a subfolder they could name a same-named file at the project root. A relative path could also lose a folder named like the project, or move to a parent folder. (refs #6375)
