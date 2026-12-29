---
section: Fixed
audience: user
area: lsp
---

- **A late diagnostic answer is collected.** A language server that answers only when asked, and answered after the edit's time budget, was never asked again, so its errors did not reach the agent while the file stayed open. The next turn end, settlement or commit check now asks it once. (refs #6162)
