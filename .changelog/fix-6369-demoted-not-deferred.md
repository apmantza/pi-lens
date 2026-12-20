---
section: Fixed
audience: user
area: lsp
---

- **A demoted scanner now says it is demoted, not deferred.** The edit verdict and coverage notice name the scanner and the measured wait budget that demoted it, once per session, without promising turn-end delivery. A pending pair that never publishes retires at its re-arm ceiling with one coverage-gap record. (refs #6369)
