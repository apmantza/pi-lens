---
section: Fixed
audience: user
area: runners
---

- **golangci-lint checks the whole package of an edited Go file.** It was given one file, so in a package of several files it reported a false `undefined:` and hid the real findings. A partly staged file is now judged with its package too, before the commit. For that file's findings the config's issue caps are now off. (refs #6775)
