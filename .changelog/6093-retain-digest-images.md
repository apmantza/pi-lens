---
section: Fixed
audience: user
area: config
---

- **Retained injections now keep working in sessions with many screenshots.** Past about ten screenshots, pi-lens stopped sending its messages again, so the prompt cache was rewritten on every request. Images no longer count toward the size limit of that check. (refs #6093)
