---
section: Fixed
audience: user
area: lsp
---

- **Windows language servers now see tools installed after the host started.** The registry PATH read no longer blocks while PowerShell runs, and its folders are added to the server search path after the existing ones. (refs #6431)
