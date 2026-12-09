---
section: Changed
audience: internal
---

- The PR body lint refuses a `Gap:` that is not a filed row when the Detection lesson says a smoke or nightly layer should have caught the bug: the Gap must name an open follow-up issue, an existing test path, or the diff must touch `scripts/smoke-tools.mjs` or a smoke workflow. (refs #5953)
