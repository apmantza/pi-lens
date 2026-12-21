---
section: Fixed
audience: internal
---

- Keep only structural evidence on LSP conformance error rows — the numeric error code, the message length, and a closed per-server reason label from literal prefixes — instead of any server text, and represent request params as ordered child-type lists without copied property names. (refs #6247)
