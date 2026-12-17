---
section: Fixed
audience: user
area: lsp
---

- **An edit's late answer is no longer read as the next edit's.** With servers that publish diagnostics without naming the edit (tinymist, marksman and others), an answer that arrived during the next edit's check counted as that edit's answer: a dirty edit could read "confirmed clean" from the earlier clean edit's answer, and a clean edit checked beside a dirty one could report the dirty one's finding. Such a check now reads as unconfirmed ("check timed out"), or keeps a finding until its wait ends. A server that publishes nothing for an edit whose answer did not change leaves that edit unanswered: marksman, measured doing so, reads one check as unconfirmed and then recovers; on other servers, clean checks can read as unconfirmed for up to five minutes after such an edit. (refs #6230)
