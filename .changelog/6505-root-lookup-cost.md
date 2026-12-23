---
section: Fixed
audience: user
area: lsp
---

- **Language server lookups no longer slow down as more projects are served.** For a file inside a served root, one edit with 64 roots went from about 100 ms before the send to under 3 ms. A file outside every root still asks each root, at a lower price. (refs #6505)
