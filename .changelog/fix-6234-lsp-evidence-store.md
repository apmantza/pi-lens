---
section: Changed
audience: internal
---

- The LSP client's diagnostic evidence (push and pull answers, their stamps, bindings and counts) moved out of `clients/lsp/client.ts` into `clients/lsp/diagnostic-evidence.ts`, under one `state.evidence` read-only record whose mutable fields are module-private behind named operations there (`tsc` refuses an outside write); the three clears each name the subset they drop. An ast-grep governance rule (`no-production-test-only-export-import`) refuses production imports and re-exports of `_*ForTests` names, and the evidence view's element types are readonly and its object frozen with `state.evidence` getter-only. No behaviour change. (refs #6234)
