---
section: Fixed
audience: user
area: lsp
---

- **A late CPU reading no longer makes a busy server look idle.** On Linux, a
  reading held back by a slow sibling could erase a newer one, and a stalled
  language server that was still working could then be restarted. A server's
  recorded CPU use also keeps its last measured value instead of dropping to 0%
  when a reading has no rate yet. (refs #6156)
