---
section: Fixed
audience: internal
---

- Read a conformance matrix diagnostic cell as `n/a` only when the server row declares it publishes no diagnostics and the capture agrees; cmake's eight unexercisable cells read `n/a` while an undeclared silent server stays `inconclusive`. (refs #6247)
