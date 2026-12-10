---
section: Changed
audience: internal
---

- Added a nightly full Vitest run on `windows-latest` (`unit-windows-nightly.yml`, advisory, never a PR gate) that compares its failures with a committed known-red baseline (`tests/support/windows-nightly-known-red.json`) through `scripts/nightly-known-red.mjs`, and files one tracking issue when the run differs from it; a test that only hit its 5 s budget is listed apart and never counted as new, but their count is held to a budget; each shard's console log supplies what the JSON report leaves out (failed suites, unhandled errors), and a shard whose failures do not add up to vitest's own counts, or whose log carries anything but the json report line after its summary, reads as incomplete, never clean, and an incomplete night advises no baseline row removal. (refs #5981)
