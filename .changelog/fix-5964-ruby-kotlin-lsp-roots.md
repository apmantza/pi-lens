---
section: Fixed
audience: user
area: lsp
---

- **Nested Ruby projects now receive their own language-server client.** A nested `Gemfile` no longer shares an ancestor Ruby client's root, and the Kotlin smoke fixture no longer treats a standard-library call as a clean-file error. (refs #5964, #5962)
