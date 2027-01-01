---
section: Fixed
audience: user
area: lsp
---

- **ast-grep no longer stops answering after ordinary file opens.** It was sent change notices for files it had not asked to watch, and a few close together hung it for the rest of the session. A scanner now hears only about the files it watches. (refs #6872)
