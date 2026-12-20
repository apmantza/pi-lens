---
section: Fixed
audience: user
area: lsp
---

- **Slow auxiliary scanners keep their late delivery.** Repeated scan cutoffs no longer disable collection for the session. Edits report deferred coverage, and the existing turn-end drain collects current answers. An unanswered auxiliary pair retires at its re-arm ceiling with a bounded coverage-gap record. (refs #6369)
