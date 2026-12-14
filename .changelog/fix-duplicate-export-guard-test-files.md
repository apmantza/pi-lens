---
section: Fixed
audience: user
area: blockers
---

- **The duplicate-export STOP no longer fires for test files.** Two test files that each define a local helper of the same name are not a redefinition, so a write to a test file is not checked, and a name owned only by a test file no longer blocks a write elsewhere.
