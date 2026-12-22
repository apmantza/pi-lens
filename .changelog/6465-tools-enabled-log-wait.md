---
section: Fixed
audience: internal
---

- Real-pi tests quit pi before they read its logs once, so a queued line can no longer fail them. (closes #6465)
