---
section: Added
audience: user
area: config
---

- **Projects can switch off opengrep, ast-grep, zizmor and typos.** Set `opengrep.enabled`, `astGrep.enabled`, `zizmor.enabled` or `typos.enabled` to `false` in a project `.pi-lens.json`; the verdict names the scanner as switched off and not run. A scanner denied through `lsp.disabledServers` is named the same way. (refs #6418)
