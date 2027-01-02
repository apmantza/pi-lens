---
section: Fixed
audience: user
area: host
---

- **Sessions that share one loaded pi-lens each work in their own folder.** A second session's edit there now names the files it broke, is formatted with that folder's settings, and holds that session's commit on its blockers. `lens_diagnostics` with `mode=all` lists the findings of the asking session's folder, marks those another session found, and says when files of another folder are left out. (refs #6895)
