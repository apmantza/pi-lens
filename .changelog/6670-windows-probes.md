---
section: Fixed
audience: user
area: runners
---

- **Windows tool names, Markdown diagnostics, and tsserver URIs resolve correctly.** A bare Windows tool name resolves through the same PATHEXT lookup a launch uses (including `.com`), so the file checked is the file started, Markdown diagnostics keep their no-fix wrapper beside the extensionless PATH anchor, and tsserver requests name the URI the receiving client opened the document under. (refs #6670, #6118)
