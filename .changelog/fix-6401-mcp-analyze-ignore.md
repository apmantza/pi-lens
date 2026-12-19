---
section: Fixed
audience: user
area: host
---

- **MCP `pilens_analyze` now skips files matched by project ignore.** A tracked archive glob in `.pi-lens.json` no longer produces live-code findings in MCP analysis, while a live file outside the glob still reports. (refs #6401)
