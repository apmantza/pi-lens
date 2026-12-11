---
section: Fixed
audience: internal
---

- The LSP smoke grid compares paths by their identity, not their spelling, so a Windows runner's 8.3 TEMP path no longer hides the record and the live client roots from the `fixToClean` and `secondProject` cells. (refs #5971)
