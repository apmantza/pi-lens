---
section: Changed
audience: internal
---

- The classified tool-result chain now records the turn-state ranges and the change-log row of a call's own write through the shared writer recorder, which takes one range per changed hunk. The ranges, rows and handled mark are the ones it recorded before; a failing turn-state write now leaves one `mutation-bridge-stage-failed` record. (refs #5551)
