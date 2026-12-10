---
section: Changed
audience: internal
---

- Added a nightly full Vitest run on `windows-latest` (`unit-windows-nightly.yml`, advisory, never a PR gate) that compares its failures with a committed known-red baseline (`tests/support/windows-nightly-known-red.json`) through `scripts/nightly-known-red.mjs`, and files one tracking issue when the run differs from it; a test that only hit its 5 s budget is listed apart and never counted as new, but their count is held to a budget, and vitest's unhandled errors, which its JSON report leaves out, are read from each shard's log. (refs #5981)
