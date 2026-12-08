---
section: Fixed
audience: user
area: tools
---

- **Reads with hashes for every line now unblock opaque edits.** Native writes whose disk pre-image and saved post-write hash match refresh disk read bindings, and a newer read with hashes for every current file line can supersede a stale binding. A pre-image refreshes only the file its tool call captured it for: a result that executed on another path keeps that file's binding stale. Files without whole-file hashes still need resolved edit ranges. (refs #5920)
