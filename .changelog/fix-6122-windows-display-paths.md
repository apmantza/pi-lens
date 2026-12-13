---
section: Fixed
audience: internal
---

- **Two test expectations now compare through the display-path functions production renders with.** The #5999 blocker-line expectation builds its path with `toRunnerDisplayPath` (the turn-end composer's own seam) instead of `path.join`, and the did-save ledger subject expectation goes through `normalizeMapKey` (the tool's `absPath` seam) instead of `path.join`; both hard-coded a native separator where the value is portable on every host, which reddened them on the Windows nightly only. (refs #6122)
