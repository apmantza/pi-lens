---
section: Changed
audience: internal
---

- **The settlement late-answer drain waits through the shared deadline seam.** Its settle bound and abort-aware poll delay now call the deadline owner's operations, leaving no local timer or deadline arithmetic in the drain. (refs #6428)
