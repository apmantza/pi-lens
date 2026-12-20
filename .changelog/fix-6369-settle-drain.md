---
section: Fixed
audience: user
area: lsp
---

- **Late auxiliary findings now reach the agent before settlement.** A bounded final wait appends findings and requests one continuation. Unanswered scans leave a bounded coverage gap and stay pending for the next dispatch; a finding entry names any remaining coverage gap. Retained injections keep their original bytes. A settlement whose delivery switches flip off mid-wait restores its pending pairs and records one bounded delivery-disabled row in the latency log. (refs #6369)
