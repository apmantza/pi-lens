---
section: Changed
audience: internal
---

- **Each tree-sitter post-filter is its own named function.** `evaluatePostFilter` was one switch of about 1,500 lines. The 74 filters are now entries in one table with the same bodies, so a CPU profile or a stack trace names the filter that ran. (refs #277)
