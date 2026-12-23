---
section: Fixed
audience: user
area: lsp
---

- **Language server lookups no longer slow down as more projects are served.** For a file inside a served root, one edit with 64 roots went from about 100 ms before the send to under 3 ms. A file in another project is cheaper too; a loose file outside every project costs what it did. (refs #6505)
