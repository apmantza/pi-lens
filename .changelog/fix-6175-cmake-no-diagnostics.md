---
section: Fixed
audience: user
area: lsp
---

- **A CMake edit no longer waits for diagnostics its server cannot report.** A server that declares it reports no diagnostics is skipped by the wait, and the result says that no server checks the file instead of reporting it unconfirmed or clean; a selected scanner's answer or unanswered gap is named beside that fact rather than hidden by it. (refs #6175)
