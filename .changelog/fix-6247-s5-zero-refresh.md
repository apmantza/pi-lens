---
section: Fixed
audience: internal
---

- Pull servers that never send `workspace/diagnostic/refresh` now declare their measured `DIAGNOSTIC_REFRESH` deviation, and the conformance classifier judges their zero-refresh cells from that declaration. (refs #6247)
