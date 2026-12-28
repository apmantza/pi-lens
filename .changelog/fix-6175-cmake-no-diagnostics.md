---
section: Fixed
audience: user
area: lsp
---

- **A CMake edit no longer waits for diagnostics its server cannot report.** A server that declares it reports no diagnostics is skipped by the wait; the result stays unconfirmed and says that no server checks the file, never clean. An answering scanner is named beside it, and full mode states how many of its findings were left out and how to see them. (refs #6175)
