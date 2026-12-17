---
section: Fixed
audience: user
area: lsp
---

- **An edit's late answer is no longer read as the next edit's.** With servers that publish diagnostics without naming the edit (tinymist, marksman and others), an answer that arrived during the next edit's check counted as that edit's answer: a dirty edit could read "confirmed clean" from the earlier clean edit's answer, and a clean edit checked beside a dirty one could report the dirty one's finding. Such a check now reads as unconfirmed ("check timed out"), or keeps a finding until its wait ends. Two slow answers in a row can still bind the second to the edit after it. After a server leaves an edit unanswered (marksman skips an answer that did not change), the next check can read as unconfirmed once. (refs #6230)
