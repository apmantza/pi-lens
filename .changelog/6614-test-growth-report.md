---
section: Added
audience: internal
---

- **CI reports the test time a pull request adds.** The advisory `Test growth`
  job reads the Unit shard results and the test history, and marks more than
  20 s added or a test over 5 s. Imports and outer hooks are not counted. The nightly history job lists the 20 slowest
  test files. (refs #6614)
