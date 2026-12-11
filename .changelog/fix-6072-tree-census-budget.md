---
section: Fixed
audience: internal
---

- **Every test that walks the repo tree now has the shared 30-second budget.** `tests/config/tree-census-timeout.baseline.json` excused 87 such tests from the rule, and one of them timed out in CI at vitest's 5-second default. All 87 carry `TREE_WALK_TIMEOUT_MS` and the baseline is gone, so a new walk without a budget cannot be excused. (refs #6072)
