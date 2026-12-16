---
section: Changed
audience: internal
---

- The classified tool-result chain now records the turn-state ranges and the change-log row of a call's own write through the shared writer recorder, which takes one range per changed hunk. What gets recorded is unchanged. (refs #5551)
