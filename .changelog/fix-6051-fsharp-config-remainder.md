---
section: Fixed
audience: user
area: lsp
---

- **`effective_config` no longer shows a server as selected when its binary was not found.** When a launch this session found no binary at any candidate path, the server's decision is now `tool-not-found` with the paths tried, as `lsp_diagnostics` names them (the MCP text lists them too), and it is counted out of the selected servers. A server whose command a trusted project overrides keeps its own verdict. A project whose only solution file is a `.slnx` is now an F# project root, and a Lua project with only a `.luarc.jsonc` now gets its language server. (refs #6051)
