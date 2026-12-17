---
section: Fixed
audience: user
area: lsp
---

- **An answer slower than the server's wait is no longer read as the next edit's.** With servers that publish diagnostics without naming the edit (tinymist, marksman and others), a dirty edit checked after a slow clean one could read "confirmed clean" from the clean edit's late answer, and a clean edit checked beside a dirty one could report the dirty one's finding. Each now reads as unconfirmed ("check timed out") or reports its own answer. A check whose answer is slower than the wait still reads as unconfirmed, not as clean. (refs #6230)
