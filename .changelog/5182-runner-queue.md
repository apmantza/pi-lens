---
section: Changed
audience: internal
area: config
---

- **Pull requests wait less for a runner.** `Prove diff`, `Changed tests
  shuffled` and `Diff coverage` now start only after `CI gate` is green. The
  format check, knip and the changelog check are steps of other jobs. The two
  shard aggregates run only when a shard is not green, and the install checks ask
  for runners after the Unit shards. The nightly starts only the advisory lint on
  the pull requests it opens: close and reopen such a pull request to start its
  tests. (refs #5182, #3801)
