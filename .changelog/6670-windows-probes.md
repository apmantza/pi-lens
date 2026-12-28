---
section: Fixed
audience: user
area: runners
---

- **Windows tool names and tsserver URIs resolve correctly.** A bare Windows tool name resolves through executable suffixes (including `.com`) instead of an extensionless shim or a fixed `.cmd` probe, and tsserver requests name the URI the receiving client opened the document under. (refs #6670, #6118)
