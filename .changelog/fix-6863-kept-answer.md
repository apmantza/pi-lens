---
section: Fixed
audience: user
area: lsp
---

- **Findings of a file you have not touched for a while no longer disappear.** An edit of another file dropped stored answers older than four minutes, and the next check of an unchanged file then waited in vain and reported the scanners as unanswered. The stored findings now stay, and a file that is deleted and comes back with the same text is checked again. (refs #6863)
