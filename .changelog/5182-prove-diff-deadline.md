---
section: Changed
audience: internal
area: config
---

- **The Prove diff job stops at its own 10-minute deadline.** `scripts/prove-diff.mjs --deadline-minutes N` bounds the whole run. Red-first goes first, mutation gets the time that is left, and the report names what it did not reach. The shuffled job runs a pull request's tests under one seed; the nightly census keeps both. (refs #5182)
