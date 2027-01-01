---
section: Fixed
audience: user
area: runners
---

- **A tool's network-path finding now lands on the edited file.** When a tool in a local folder reports a `\\server\share` path, clippy, credo, mypy and phpstan name the path in the message and do not open it. (refs #6375)
