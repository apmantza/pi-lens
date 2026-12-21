---
section: Fixed
audience: user
area: lsp
---

- **Elixir edits no longer burn the wait budget or lose clean confirmation.** The early-empty hold that made a clean edit unconfirmed and still missed the finding at the deadline is removed; the remaining elixir finding-loss rows stay tracked by the open production-budget issue. (refs #6423)
