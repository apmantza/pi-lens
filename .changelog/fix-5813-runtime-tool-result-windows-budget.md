---
section: Fixed
audience: internal
---

- Test files declare their file-level timeout through `fileTestTimeout`, which keeps the lane-scaled budget (15 s on Windows for `runtime-tool-result.test.ts`) and preserves a longer runner-configured timeout (the mutation and diff-coverage 30 s) instead of lowering it. (refs #5813)
