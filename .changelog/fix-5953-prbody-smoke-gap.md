---
section: Changed
audience: internal
---

- The PR body lint refuses a `Gap:` that is not a filed row when the Detection lesson says a smoke or nightly layer should have caught the bug: the Gap must name an open follow-up issue (a pull request number refuses), an existing test path, or the diff must keep (add or modify) `scripts/smoke-tools.mjs`, a smoke workflow, or — for a `nightly:<workflow>` layer — the workflow the layer names. (refs #5953)
