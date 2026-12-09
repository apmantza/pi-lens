---
section: Fixed
audience: user
area: blockers
---

- **A corrupt or unreadable mark store is no longer overwritten by the next mark.** A diagnostic-disposition or actionable-warning store that fails to parse or cannot be read is left untouched, and `lens_diagnostic_mark` reports that the mark did not land and names the file. The store is noted once per session in the health summary. While the file stays broken its marks are not applied, so the findings it hid show again. (refs #5983)
