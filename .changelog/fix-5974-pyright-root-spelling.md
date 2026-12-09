---
section: Fixed
audience: user
area: lsp
---

- **Python imports now clear after pi creates a module in a linked or short-name folder.** When the session folder is reached through a link, or on Windows through a short 8.3 name such as `RUNNER~1`, pyright now hears about files pi-lens writes and about a `pyrightconfig.json` created after it started, so the missing-import finding clears. (refs #5974)
