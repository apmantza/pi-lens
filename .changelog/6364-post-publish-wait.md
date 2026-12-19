---
section: Fixed
audience: internal
---

- **Post-publish checks wait for npm to serve the released version.** They poll `npm view pi-lens@<version> version` for up to 30 min and report `registry-timeout` separately from an install failure, so a lagging registry no longer files a false p1. (refs #6364)
