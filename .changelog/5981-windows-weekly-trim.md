---
section: Changed
audience: internal
---

- The full Windows unit suite runs weekly (Saturday 01:45 UTC) instead of nightly, leaves out the files the per-PR Windows lane runs and the files a fail-closed import-closure classifier proves platform-free, and the install kill-switch census no longer builds a parent index of every syntax node (19.6 s to 9.3 s). (refs #5981)
