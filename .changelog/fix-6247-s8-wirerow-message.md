---
section: Fixed
audience: internal
---

- Keep a bounded, redacted server `errorMessage` on conformance error rows and a value-free request `paramsShape` on request rows, so a refused request can be diagnosed from the nightly artifact without carrying machine paths or credential-like text. (refs #6247)
