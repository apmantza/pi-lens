---
section: Fixed
audience: user
area: host
---

- **Git settings passed in the environment survive on Windows in any letter case.** For the tools it starts, pi-lens turns off the Git file monitor. When the caller had written `GIT_CONFIG_COUNT` in another case, that replaced the caller's first setting.
