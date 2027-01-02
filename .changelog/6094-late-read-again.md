---
section: Fixed
audience: user
area: lsp
---

- **A late language-server answer is no longer judged from an old reading.** A
  server that answered while another was being asked is now read by the same
  commit gate and turn end. An error is no longer stuck after a file was briefly
  rewritten and restored, and an answer about older text no longer counts as
  checked against the current file. (refs #6094)
