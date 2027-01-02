---
section: Fixed
audience: user
area: host
---

- **Listeners now hear about a deferred batch before it writes, and always hear it end.** `pilens:format:start` came after autofix had already rewritten a file, and a batch with autofix only never sent `pilens:format:done`. Every batch now sends both, and `done` also names the changed, pending and failed files. (refs #6776)
