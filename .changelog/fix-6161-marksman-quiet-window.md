---
section: Fixed
audience: user
area: lsp
---

- **Markdown edits no longer wait out marksman's full 1.5 s budget on a clean file.** A warm marksman that stays silent ends its wait at a measured 750 ms quiet window and reads confirmed clean, and a first edit that joins the session's spawn no longer reads unconfirmed for the cold start. (refs #6161)
