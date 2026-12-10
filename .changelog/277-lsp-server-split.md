---
section: Changed
audience: internal
---

- The LSP server registry is split by job (refs #277): `clients/lsp/server.ts` keeps `LSPServerInfo`, `LSP_SERVERS` and its lookups and re-exports the rest; root resolution moves to `server-roots.ts`, launch resolution to `server-launch.ts`, and the definitions to one module per language family under `clients/lsp/servers/`. A declarative `launch` field (`launchedServer`) replaces the hand-written `spawn` bodies that only passed data to `resolveAndLaunch`.
