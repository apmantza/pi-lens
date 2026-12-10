---
section: Fixed
audience: user
area: lsp
---

- **A nested Ruby, F# or Lean project now gets its own language-server client.** A directory holding only a `Gemfile`, an `.fsproj` or `.sln`, or a Lake file (`lakefile.lean`, `lakefile.toml`, `lean-toolchain`) used to share an ancestor client's root, so the server read the ancestor's bundle or project instead of its own. (refs #5964)
