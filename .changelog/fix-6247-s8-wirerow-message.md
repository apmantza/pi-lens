---
section: Fixed
audience: user
area: security
---

- **Credential-like values are now redacted from logs and error text.** Key/value pairs and Bearer/Basic values are scrubbed by the shared secrets redactor, and LSP conformance error rows keep a bounded redacted message while request rows keep a value-free params shape. (refs #6247)
