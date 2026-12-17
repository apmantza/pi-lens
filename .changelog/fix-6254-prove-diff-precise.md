---
section: Changed
audience: internal
---

- The advisory `Prove diff` check judges red-first only for a bug fix, excuses a still-passing file the PR body lists as `Control: <test file>: <reason>`, reads a Stryker tool failure as `inconclusive`, and prints one `prove-diff-verdict` line per run. (refs #6254)
