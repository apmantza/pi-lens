---
section: Fixed
audience: user
area: blockers
---

- **A late rust-analyzer error now reaches turn end and the final wait.** It
  was held for publications the server never sends. Turn end, the final wait
  and the commit gate judge a late answer the same way, and the final wait no
  longer polls a language server that is gone. (refs #6471)
