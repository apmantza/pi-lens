---
section: Fixed
audience: user
area: runners
---

- **PowerShell files under a folder such as `awk [1]` are analyzed again.**
  PSScriptAnalyzer read the path as a wildcard, matched no file and reported it
  clean. (refs #6475)
