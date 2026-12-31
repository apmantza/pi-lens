---
section: Added
audience: user
area: lsp
---
- **`enabled`, `name` and built-in ids now work in `lsp.servers`.** `enabled: false` turns off that server, custom or built-in, and a project cannot turn a server back on that your global config turned off. `name` defaults to the server id. An entry that uses a built-in server's id (such as `python`) now replaces that server's `command`, `args`, `env` or `initializationOptions` instead of adding a second server; its `extensions` and `covers` have no effect. (refs #2372)
