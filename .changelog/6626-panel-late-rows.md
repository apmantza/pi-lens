---
section: Fixed
audience: user
area: blockers
---

- **The panel and `lens_diagnostics` show late scanner findings.** A server that
  has not answered keeps its earlier findings. A late answer about the file as it
  is now replaces them. One that pi-lens cannot confirm only adds, and the note
  says so. Each error row in the panel names its file. After an edit,
  `pilens:diagnostics` sends the earlier findings that were kept too. (refs #6626)
