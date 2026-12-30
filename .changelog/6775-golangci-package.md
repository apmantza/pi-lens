---
section: Fixed
audience: user
area: runners
---

- **golangci-lint checks the whole package of an edited Go file.** It was given one file, so in a package of several files it reported a false `undefined:` and hid the real findings. It does not judge staged or HEAD bytes that differ from the disk any more, and says so. (refs #6775)
