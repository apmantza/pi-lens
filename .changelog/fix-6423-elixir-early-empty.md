---
section: Fixed
audience: user
area: lsp
---

- **Elixir edits no longer read clean before the finding arrives.** The language server publishes an early empty set for an edited document; the wait holds it until the finding arrives or the budget ends, and turn-end collects a late finding. (refs #6423)
