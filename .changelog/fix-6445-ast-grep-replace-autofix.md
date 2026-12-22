---
section: Changed
audience: user
area: config
---

- **`ast_grep_replace` now applies with autofix disabled.** Turning off `autofix.enabled` no longer refuses an agent's `apply: true` rewrite; `tools.ast_grep_replace.enabled: false` still turns the tool off. (refs #6445)
