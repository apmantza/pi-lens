---
section: Fixed
audience: internal
---

- The diff-coverage job and the Stryker range lane no longer file hunks under a path the diff never touched when an added line starts with `++ b/`. Four `git diff` readers now share one hunk reader in `scripts/lib/diff-hunks.mjs`, which reads a `+++` line as a header only outside a hunk. (refs #5894)
