---
section: Fixed
audience: user
area: blockers
---

- **A full scan no longer turns a helper's advisory finding into a blocker.** `lens_diagnostics mode=full` now reports a typos or zizmor error as a warning unless your project has that tool's config file, as the other diagnostics checks already did. (refs #6758)
