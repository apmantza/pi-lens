---
section: Fixed
audience: user
area: tools
---

- **Fresh reads now unblock edits that use opaque anchors.** Observed writes whose disk pre-image matches refresh disk read bindings, and a newer read with hashes for every current file line can supersede a stale binding. Files without whole-file hashes still need resolved edit ranges. (refs #5920)
