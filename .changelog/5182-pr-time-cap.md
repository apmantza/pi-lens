---
section: Changed
audience: internal
area: config
---

- **No job of a pull request run may take more than 14 minutes.** Jobs that `CI gate` waits for are capped at 13. A job that reaches its cap is cancelled and never counts as passed. (refs #5182)
