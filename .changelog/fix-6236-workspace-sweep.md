---
section: Changed
audience: internal
---

- Extracted the workspace diagnostics sweep (`ensureWarmForSweep`, `runWorkspaceDiagnostics`, `tryWorkspacePull`, `collectWorkspaceDiagnosticFiles`, and `SweepIndexGate`) out of `LSPService` (`clients/lsp/index.ts`) into `clients/lsp/workspace-sweep.ts` behind the narrow `WorkspaceSweepHost` interface with zero imports from `index.ts`. (refs #6236)
