---
section: Fixed
audience: internal
---

- The late-primary-findings tests reset the pending runner store between tests, so a shuffled order no longer fails a quiet-turn assertion. (refs #6804)
