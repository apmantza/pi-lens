---
section: Fixed
audience: user
area: install
---

- **A failed linter install is now retried in the same session.** The first
  retry waits 5 minutes and the second waits 10 more, instead of the tool
  staying off until the next session. After three failures the tool waits for the
  next session, so an offline host does not pay for an install on every edit. A
  managed tool whose version check timed out is checked again after 30 seconds,
  not 60. (refs #6388)
