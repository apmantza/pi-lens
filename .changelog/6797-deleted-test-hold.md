---
section: Fixed
audience: user
area: runners
---

- **A deleted test file no longer holds the commit.** With `--lens-guard`, a failing test that you delete or move stops blocking the commit, and pi-lens says at the end of the turn that the hold ended because the file was deleted, not because it passed. Test files still there keep holding. (refs #6797)
