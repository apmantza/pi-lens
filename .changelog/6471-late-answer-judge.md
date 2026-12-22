---
section: Fixed
audience: user
area: blockers
---

- **The final wait no longer polls a language server that is gone.** Turn end,
  the final wait and the commit gate now judge a late answer the same way. The
  commit gate also waits for a server's backlog of scans, and an answer that
  lands during the last poll is delivered. (refs #6471)
