---
section: Fixed
audience: user
area: tools
---

- **A slow formatter lookup no longer loses the format.** When the check for a formatter took longer than five seconds, pi-lens skipped the file, counted it as formatted and could let a second formatter rewrite it. It now tries again at the next turn end, then says once that the file was not formatted. (refs #4909)
