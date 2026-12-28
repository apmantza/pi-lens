---
section: Changed
audience: internal
---

- **The pre-push hook leaves the idle-startup witness to CI.** The test takes 64 s of CI time and starts real pi sessions, like the other real-harness suites the hook already defers. A new check fails when a real-harness suite that records 10 s or more is not deferred. (refs #4724)
