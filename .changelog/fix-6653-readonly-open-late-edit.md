---
section: Fixed
audience: user
area: lsp
---

- **A waiting edit now reaches a server another session opened read-only.** The late open still sends the edit's text first, its save notice where the server asks for one, and its diagnostics request, and reports a missing answer once. A save a server holds until its publication is no longer sent twice, and a save on one server no longer marks another server's answer stale. (refs #6653)
