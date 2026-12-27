---
section: Changed
audience: internal
---

- **The Windows unit job now runs the tests a pull request adds or changes.** The run reuses the existing enumeration and known-red comparison, leaves out unavailable lanes, and lists excluded and over-cap files in the job summary. (refs #6122)
