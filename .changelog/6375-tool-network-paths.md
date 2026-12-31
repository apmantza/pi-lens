---
section: Security
audience: user
area: security
---

- **A network path from a tool is no longer opened.** When a tool in a local
  folder reports a `\\server\share` path, clippy, credo, mypy and phpstan show
  the finding on the edited file and name the path in the message. (refs #6375)
