---
section: Fixed
audience: user
area: lsp
---

- **C# language servers now share a solution root across multi-project repositories.** `csharp-ls` and OmniSharp now start at the nearest folder (up to the workspace or Git root) that holds one `.sln` or `.slnx` listing the file's project, so a cross-project edit reaches the projects that reference it. A folder with two solution files is never used as the root. (refs #5937)
