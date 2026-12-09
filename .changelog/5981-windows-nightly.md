---
section: Changed
audience: internal
---

- Added a nightly full Vitest run on `windows-latest` (`unit-windows-nightly.yml`, advisory, never a PR gate) that compares its failures with a committed known-red baseline (`tests/support/windows-nightly-known-red.json`) through `scripts/nightly-known-red.mjs`, and files one tracking issue when the run differs from it. (refs #5981)
