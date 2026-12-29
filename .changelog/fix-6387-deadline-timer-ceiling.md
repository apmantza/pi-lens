---
section: Fixed
audience: internal
---

- **The shared deadline helpers cap a wait at Node's longest timer.** `withDeadline`, `withBudget`, `bounded` and `sleep` no longer time out after 1 ms when the budget is above 2^31-1 ms, and neither does a warm-attach request. The turn-end cascade settle and the cascade reference lookup now use `withDeadline`, and the race census refuses every new hand-rolled promise timer race. (refs #6387)
