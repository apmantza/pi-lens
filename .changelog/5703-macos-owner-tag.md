---
section: Fixed
audience: user
area: runners
---

- **Early macOS runners now carry the owner tag.** The first runners of a session wait briefly for the start time of pi-lens, and pi-lens records a time it cannot read, so cleanup after a crash can recognise their helpers. A helper no longer keeps the owner tag of another pi-lens process when its own is unknown. (refs #5703)
