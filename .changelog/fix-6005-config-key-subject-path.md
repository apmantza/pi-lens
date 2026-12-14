---
section: Fixed
audience: user
area: tools
---

- **A rejected config key no longer reports a filesystem fault.** One rejected key inside a project config file is recorded against the file itself, so `pilens_health` stops counting a path identity fallback that never happened, and the key stays in the row's metadata. (refs #6005)
