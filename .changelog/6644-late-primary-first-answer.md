---
section: Fixed
audience: user
area: lsp
---

- **A language server that starts after an edit check now delivers its first answer.** The extension collects that answer at turn end instead of losing it until the file is checked again. Thanks @amchen2310 for the report. (refs #6644)
