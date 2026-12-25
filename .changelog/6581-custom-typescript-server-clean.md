---
section: Fixed
audience: user
area: lsp
---

- **A TypeScript server you configure yourself now confirms clean files.** A `servers.<id>` entry or a `serverOverrides.typescript.command` that runs typescript-language-server no longer answers "check timed out" after an edit that keeps a file clean, and a custom server's findings outside every tsconfig show as warnings. (refs #6581)
