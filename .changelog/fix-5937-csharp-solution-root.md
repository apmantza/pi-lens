---
section: Fixed
audience: user
area: lsp
---

- **C# language servers now share a solution root across multi-project repositories.** Both `csharp-ls` and OmniSharp now hoist from a nested `.csproj` to the nearest ancestor `.sln` or `.slnx` (up to the workspace or Git root) that declares that project, so cross-project edits reach referencing projects without leaving stale diagnostics. (refs #5937)
