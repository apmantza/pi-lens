---
section: Fixed
audience: user
area: tools
---

- **A cancelled folder check now says which files it never started.** `source=lsp` with `path=<folder>` counted every file in the folder as scanned and did not mention the ones it never reached. A folder now prints like a list of files: it names the files never started, lists file errors, and shows the outcome counts. Finding rows stay relative to the folder. (refs #6758)
