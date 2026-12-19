---
section: Fixed
audience: internal
---

- **Post-publish checks wait for npm to serve the released version.** They poll `npm view pi-lens@<version> version` for up to 30 min with each poll bounded to the remaining wait, stop at once on a non-`ETIMEDOUT` npm spawn error as `registry-error`, and report both separately from an install failure. The outcome artifacts are best-effort so a transport error cannot change a verdict or block the p1 issue. (refs #6364)
