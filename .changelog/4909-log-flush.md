---
section: Fixed
audience: user
area: host
---

- **Log lines written during a shutdown flush are no longer cut.** The flush waited for each log once, so a line logged to an already finished one could still be half written when pi exited. (refs #4909)
