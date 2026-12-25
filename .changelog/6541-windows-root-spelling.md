---
section: Fixed
audience: user
area: lsp
---

- **On Windows, a changed or deleted file makes the server recheck again.** The server's root was compared as two different spellings of one folder, so a repeat check of unchanged text could reuse the old answer. (refs #6541)
