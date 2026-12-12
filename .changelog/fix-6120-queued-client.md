---
section: Fixed
audience: user
area: lsp
---

- **Concurrent checks reuse the same language server after an eviction.** A queued check could start a second server for the same project and evict another idle server. (refs #6120)
