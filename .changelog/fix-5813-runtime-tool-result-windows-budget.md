---
section: Fixed
audience: internal
---

- Give three measured cases in `runtime-tool-result.test.ts` the lane-scaled `scaledTestTimeout(5_000)` budget (15 s on Windows at scale 3, 5 s on Linux) without widening the file's other tests. (refs #5813)
