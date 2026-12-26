---
section: Fixed
audience: user
area: runners
---

- **Lockfiles such as `aube-lock.yaml` are now skipped as generated.** The extension stops running linters on recognized package-manager lockfiles, including `aube-lock.yaml` and other current lockfile names it missed. Install detection keeps its own exact list so a changed `Cargo.lock` or `Pipfile.lock` still restarts language servers. (refs #6646)
