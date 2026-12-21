---
section: Added
audience: user
area: config
---

- **Projects can switch off opengrep, ast-grep, zizmor and typos.** Set `opengrep.enabled`, `astGrep.enabled`, `zizmor.enabled` or `typos.enabled` to `false` in a project `.pi-lens.json`; the verdict names the scanner as switched off and not run. A scanner denied through `lsp.disabledServers` is named the same way. Warm-attached edits whose auxiliary scanner the incumbent defers fall back to local collection, so the edit's late findings still reach the agent; a peer's slow auxiliary scan stays attributed to the requesting session and never surfaces in the incumbent's own turn. (refs #6418)
