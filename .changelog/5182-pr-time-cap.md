---
section: Changed
audience: internal
area: config
---

- **No job of a pull request run may take more than 14 minutes.** The Unit
  suite runs in eight shards with fresh weights, and 39 test files that mostly
  wait run three at a time. The model check uses five shards and skips two files
  it never reads. `Prove diff` stops at its own 10-minute deadline and names what
  it did not reach. A pull request shuffles its changed tests under one seed; the
  nightly run keeps both. A job that reaches its cap is cancelled and does not
  count as passed, unless a test or model-check shard had finished its gating
  steps. (refs #5182, #3801)
